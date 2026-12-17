# ah — Aletheia Harness

A local-first coding agent harness. `ah` finds the model runtimes on your machine, sizes every request to what the model and your memory can actually hold, repairs the tool-calling and wire-format quirks of local servers, and measures everything: per-turn latency, TTFT, prefill/decode speed, KV-cache reuse, GPU utilisation, memory and energy. It ships with a sandboxed multi-language coding benchmark, built-in image generation and 3D modelling, a CLI and a local web app.

Nothing about models or vendors is hardcoded: runtimes are discovered by port scan and API fingerprint, capabilities come from the runtimes themselves, cloud providers (optional) come from the models.dev catalog, and wire-format differences are learned from server errors.

- **Runtimes**: Ollama, llama.cpp `llama-server`, LM Studio, ComfyUI, stable-diffusion.cpp / A1111 (`sdapi`), and anything OpenAI-compatible (mlx_lm.server, vLLM, SGLang, vllm-mlx, LocalAI...). Optional cloud: Anthropic (official SDK), Gemini, and every OpenAI-compatible provider listed on models.dev.
- **Models**: live runtime listings + models.dev + OpenRouter, searchable by kind (chat, image-gen, 3d-gen, embedding, tts), modality, context, tool support, cost.
- **Agent**: 19 validated, permission-gated tools; retries, compaction, silent-truncation detection, text tool-call recovery (12 formats) and a text tool protocol for models without native tool calling.
- **Aletheia loop** ([docs/ARCHITECTURE-NEXT.md](docs/ARCHITECTURE-NEXT.md)): the model is an untrusted witness; the harness is the authority for completion, memory and working context. It keeps its own evidence ledger of what tool calls did, and compaction rebuilds long-task context from the task, that evidence and only then the model's notes. Runs that changed files must pass a check before finishing, every run gets a verdict (`verified` / `failed` / `unverified`) independent of the model's reply, and persistent memory admits harness-written lessons only from verified runs, with trust that rises and falls with the outcomes of the runs that recall it.
- **Desktop control**: `screenshot` and `computer` (click, drag, scroll, type, key combos, open apps) on macOS and Linux, approval per action by default, with a live screen view in the web console.
- **Extensions**: MCP servers (stdio and Streamable HTTP, Claude Desktop config format), plugins, agentskills.io skills; workspace-provided extensions load only for trusted workspaces.
- **Telemetry**: SQLite + JSONL + OTLP (GenAI semantic conventions); hardware per turn.
- **Benchmarks**: 8-task suite (TypeScript, Python, Go, Rust; bugfix, feature, refactor, cross-file debugging, compile errors, mutation-graded test writing) with hidden graders; pass@k, pass^k, Wilson intervals; ablation mode; serving throughput benchmark.
- **Media**: ComfyUI / sdapi / provider image generation; procedural 3D modelling to GLB/glTF/OBJ/STL with rendered previews.

## Install

**Desktop download.** `bun run release` writes the artifacts to `dist/release/`:

- macOS: `ah-<version>-macos-<arch>.dmg`. Drag `ah.app` to Applications. The app is ad-hoc signed, not notarized, so macOS blocks the first launch: open System Settings > Privacy & Security and click Open Anyway (or run `xattr -dr com.apple.quarantine /Applications/ah.app`). Opening it asks for a project folder, then the web app opens in your browser. Closing the Terminal window stops ah. The CLI is inside the app: `ln -s /Applications/ah.app/Contents/MacOS/ah /usr/local/bin/ah`.
- Windows: `ah-<version>-windows-x64.zip`. Unzip, run `Start ah.cmd`. Untested on a real Windows machine so far.
- Linux: `ah-<version>-linux-<arch>` is a single binary; `ah serve --pick` uses `zenity` for the folder dialog.

**From source.** Requires [Bun](https://bun.sh) ≥ 1.4.

```bash
git clone https://github.com/hotocoo/ah && cd ah
bun install
bun run build            # single binary: dist/ah
./dist/ah doctor         # or: bun src/cli/main.ts doctor
```

## First run

1. Open ah (the app, or `ah serve`) and pick a project folder.
2. No model yet? Open **Models**. "On this machine" lists GGUF files already in your Hugging Face cache or LM Studio folders; **Start model server** serves them all through one llama.cpp process (needs `llama-server`: `brew install llama.cpp`). A model loads the first time you pick it. Or add a provider key in the same tab.
3. In **Console**, pick the model from the dropdown and describe a task. Type `/` for commands (each says when to use it); after a command, its options are listed too (models after `/advisor`, intervals after `/loop`, files after `/graph`). Hover any tab or control for what it does.

## Use

```bash
ah doctor                                   # runtimes, models, hardware found on this machine
ah run "the tests in src/ fail, fix them"   # one task in the current directory (asks before writes)
ah run --yes -m llamacpp/ggml-org/MiMo-V2.6-Distill-Qwen-9B-GGUF "add a --json flag to the CLI and a test for it"
ah chat                                     # interactive session (commands below)
ah run --yes --goal "bun test passes and README documents --json" "add a --json flag"   # work until an independent check agrees
ah models coder --local --tools             # search the catalog
ah bench run --model llamacpp/ggml-org/MiMo-V2.6-Distill-Qwen-9B-GGUF --trials 3
ah bench throughput --model llamacpp/ggml-org/MiMo-V2.6-Distill-Qwen-9B-GGUF
ah telemetry                                # latency / TTFT / tok/s / cache / tool health
ah image "isometric server rack" -o rack.png
ah 3d "a wooden desk with a lamp" -o desk.glb
ah serve                                    # web app on http://127.0.0.1:4747/ (opens your browser)
ah memory search "build error"              # persistent memory (lessons, notes, episodes)
ah mcp                                      # connect MCP servers from ~/.ah/config.json, list tools
ah plugins                                  # plugins and skills that load here
ah trust                                    # allow this workspace's own .mcp.json / plugins / skills
AH_COMPUTER=auto ah run --yes "open Safari and search for bun release notes"   # desktop control without prompts
```

Chat commands (`ah chat` and the web console; Tab in `ah chat` completes them and their arguments):

| command | what it does |
|---|---|
| `/goal <condition>` | keep working until an independent judge (fresh context, the check re-run, the diff) says the condition holds; its reasons go back to the model; `/goal clear` |
| `/verify [criterion]` | the same judge on demand, against the last task or a criterion; a failing check is never overruled |
| `/advisor [model\|off]` | like Claude Code: sets a stronger advisor model, and the agent calls the `advisor` tool on its own when stuck or before finishing. `advisorModel` in config sets one for every session; no argument shows the current one |
| `/loop [30s\|5m\|1h] [Nx] <task\|command>` | repeat a task, or a command such as `/flow steps.json`, on an interval, or back to back until the judge says done; each retry gets the judge's reasons, and it stops when blocked on you or out of runs |
| `/flow <steps.json> [redo\|approve <step> \| plan <goal>]` | run a graph of steps (`{"steps": [{"id", "task", "done", "needs", "approve"}]}`) in dependency order, each until the judge says its `done` holds; state is kept in `.ah/flow-state/`, so a rerun skips accepted steps and redoes only a changed or named step and what depends on it. `plan <goal>` has the agent write the steps file for you to review; a step with `"approve": true` runs only after `approve <step>` |
| `/graph [symbol\|path]` | code graph without a model call: outline, or a symbol's definitions, callers and calls (also the agent's `graph` tool) |
| `/memory` | what this session recalled from memory, learned and changed, run by run (memory links; no model call) |
| `/dream` | consolidate the session into memory: forget what lost trust, save a few notes for later sessions (also runs when `ah chat` ends in auto mode) |

### Web app

```bash
cd your-project && ah serve          # or: bun run dev   (from a checkout: bun src/cli/main.ts serve)
```

Opens `http://127.0.0.1:4747/` in your browser; if 4747 is taken it picks a free port and prints the URL. The app works on the directory you started it in (`-C <dir>` to choose another). `--port N` fixes the port, `--no-open` skips the browser. It listens on loopback only, and every API call needs the per-launch token embedded in the page, so other sites and other machines cannot drive the agent.

In the console:

- `Enter` sends, `Shift+Enter` adds a line. `@` completes a workspace path; mentioned files are attached to the task (also in `ah run "fix @src/a.ts"`).
- While a task runs, `Enter` steers it (your message joins before the next model call) and `Esc` or Stop cancels it. Runs belong to the server, so closing or reloading the tab does not stop them; reopening the session replays it and follows the live run.
- Consecutive tool calls fold into one step titled by what the model said it was doing; each call expands to its diff, command or output. Long tool calls show live progress while they are written.
- The permission picker sets what the agent may do without asking (`ask`, `auto`, `read-only`). **Changes** (and **Review changes** after a run) shows the uncommitted git diff.
- The right panel traces every turn: TTFT, decode speed, context use, GPU load, retries, compactions. `⌘K` opens the command palette.

Sessions are saved under `~/.ah/sessions` per workspace: they survive a restart, and sending a message to an old session continues its conversation.

Example `ah run` on MiMo-V2.6-Distill-Qwen-9B (Q8_0 GGUF, served with `llama serve -hf ggml-org/MiMo-V2.6-Distill-Qwen-9B-GGUF`):

```
context window 262144 (fixed by the runtime at load time) · tools native
sampling: temp 0.6 top_p 0.95 top_k 20 template {"enable_thinking":true} (model card XiaomiMiMo/MiMo-V2.6-Distill-Qwen-9B)
  ⏵ read math.test.ts       ✓ read_file 1ms
  ⏵ read math.ts            ✓ read_file 0ms
  turn 3: 1.1s ttft 377ms · in 2744 out 41 · prefill 598.6 tok/s decode 46.8 tok/s
  ⏵ edit math.ts            ✓ edit_file 0ms · math.ts
  ⏵ run tests               ✓ run_tests 9ms
Fixed. The bug was in `math.ts`: `add` subtracted instead of adding.
■ completed · 5 turns · 5 tools (0 err) · 9.0s · in 13408 out 232
```

Sampling comes from the model's own `generation_config.json` on Hugging Face (followed from the GGUF repo to its `base_model`), and `enable_thinking` is set because the chat template supports it.

## Benchmark results

<!-- BENCH-RESULTS -->
Measured on Apple M4 Max, 64 GB unified memory. 8 tasks × 3 trials per model; each trial in a fresh sandbox, graded by hidden tests.

| model · runtime | mode | trials passed (95% CI) | pass@1 | pass^k | tasks solved ≥1× / every trial | turns / trial | tool error rate | wall p50 / trial | decode tok/s |
|---|---|---|---|---|---|---|---|---|---|
| ggml-org/MiMo-V2.6-Distill-Qwen-9B-GGUF · llamacpp | ah | 20/24 (64%–93%) | 83% | 75% | 7 / 6 of 8 | 10.8 | 21% | 44 s | 45.0 |
| ggml-org/MiMo-V2.6-Distill-Qwen-9B-GGUF · llamacpp | baseline (ah adaptations off) | 18/24 (55%–88%) | 75% | 75% | 6 / 6 of 8 | 10.4 | 12% | 44 s | 46.5 |
| mlx-community/MiMo-V2.6-Distill-Qwen-9B-OptiQ-4bit (tool-parser field fixed) · openai-compatible | ah | 14/24 (39%–76%) | 58% | 50% | 5 / 4 of 8 | 10.3 | 16% | 49 s | 64.5 |

Per task (passes / trials):

| task | ggml-org/MiMo-V2.6-Distill-Qwen-9B-GGUF · llamacpp | ggml-org/MiMo-V2.6-Distill-Qwen-9B-GGUF · llamacpp baseline | mlx-community/MiMo-V2.6-Distill-Qwen-9B-OptiQ-4bit (tool-parser field fixed) · openai-compatible |
|---|---|---|---|
| ts-bugfix-pagination | 3/3 | 3/3 | 3/3 |
| go-feature-stack | 2/3 | 3/3 | 0/3 |
| py-bugfix-duration | 3/3 | 3/3 | 3/3 |
| rust-fix-compile-and-logic | 3/3 | 3/3 | 2/3 |
| ts-debug-cross-file | 3/3 | 3/3 | 3/3 |
| ts-feature-lru | 0/3 | 0/3 | 0/3 |
| ts-multifile-rename | 3/3 | 3/3 | 3/3 |
| ts-write-tests | 3/3 | 0/3 | 0/3 |

Ablation on ggml-org/MiMo-V2.6-Distill-Qwen-9B-GGUF · llamacpp (A = baseline, B = ah):

| task | A: baseline | B: ah | Δ pass rate | significance (Wilson 95%) |
|---|---|---|---|---|
| go-feature-stack | 3/3 | 2/3 | -33 pts | same |
| py-bugfix-duration | 3/3 | 3/3 | +0 pts | same |
| rust-fix-compile-and-logic | 3/3 | 3/3 | +0 pts | same |
| ts-bugfix-pagination | 3/3 | 3/3 | +0 pts | same |
| ts-debug-cross-file | 3/3 | 3/3 | +0 pts | same |
| ts-feature-lru | 0/3 | 0/3 | +0 pts | same |
| ts-multifile-rename | 3/3 | 3/3 | +0 pts | same |
| ts-write-tests | 0/3 | 3/3 | +100 pts | same |
| overall | 18/24 | 20/24 | +8 pts | same |

Reports: [ggml-org/MiMo-V2.6-Distill-Qwen-9B-GGUF · llamacpp](examples/bench/2026-09-23/llamacpp-mimo-v2.6-distill-qwen-9b-q8_0/report.md) · [ggml-org/MiMo-V2.6-Distill-Qwen-9B-GGUF · llamacpp baseline](examples/bench/2026-09-23/llamacpp-mimo-v2.6-distill-qwen-9b-q8_0-baseline/report.md) · [mlx-community/MiMo-V2.6-Distill-Qwen-9B-OptiQ-4bit (tool-parser field fixed) · openai-compatible](examples/bench/2026-09-23/mlx-mimo-v2.6-distill-qwen-9b-optiq-4bit/report.md)
<!-- /BENCH-RESULTS -->

How to read these numbers:

- **Model and serving.** [MiMo-V2.6-Distill-Qwen-9B](https://huggingface.co/XiaomiMiMo/MiMo-V2.6-Distill-Qwen-9B) (Xiaomi, 2026), served exactly as its cards recommend: `llama serve -hf ggml-org/MiMo-V2.6-Distill-Qwen-9B-GGUF` (Q8_0) and `optiq serve --model mlx-community/MiMo-V2.6-Distill-Qwen-9B-OptiQ-4bit`. `ah` applied the card's sampling (temperature 0.6, top_p 0.95, top_k 20) and `enable_thinking: true` automatically.
- **Ablation.** Same model and server, with every `ah` local-model adaptation switched off (`--baseline`). `ah` passed 20/24 trials vs 18/24; the difference comes from `ts-write-tests` (3/3 vs 0/3) against `go-feature-stack` (2/3 vs 3/3). With three trials per task the Wilson intervals overlap, so this is **not** a statistically significant difference; turns per trial were similar. Several adaptations exist because of failures seen on other runs (see `docs/DECISIONS.md` D21-D24) and matter most on weaker servers and models.
- **MLX run.** The OptiQ repo's `tokenizer_config.json` names the wrong tool parser, which makes mlx-lm drop every tool call; the run used a local copy with that one field corrected (see `docs/ROADMAP.md`). Two `ts-write-tests` trials were lost when mlx-lm crashed with `[metal::malloc] Resource limit (499000) exceeded` and restarted; `ah` now retries unreachable servers with backoff. A supplementary re-run of that task (after the fix) also scored 0/3 (turn and time limits), so the lost trials did not change the result: [`examples/bench-supplementary/`](examples/bench-supplementary/).
- **4-bit vs 8-bit.** The Q8_0 GGUF on llama.cpp solved more tasks than the OptiQ 4-bit MLX build (7/8 vs 5/8); the MLX server decoded faster (64.5 vs 45.0 tok/s).
- `ts-feature-lru` (implement an LRU cache from a written spec, 20-turn limit) was not solved by any configuration.

### 2026-09-24: with the evidence loop

Same model, server, suite and trial count as the rows above, with the evidence ledger, completion gate and syntax check on (memory and user extensions are off in benchmarks).

| run | trials passed (95% CI) | pass@1 | pass^3 | tool error rate | harness verdict agrees with hidden grader | completion-gate firings |
|---|---|---|---|---|---|---|
| ah + evidence loop | 18/24 (55%-88%) | 75% | 50% | 17% | 23/24 | 0 |

- The pass rate (18/24) is within noise of the 20/24 run without the loop: this run shows neither a gain nor a loss.
- The completion gate never fired: MiMo already runs the tests before finishing. The gate targets models that stop without checking.
- New result: the harness's own verdict (computed from what tool calls did, without seeing the grader) matched the hidden grader on 23 of 24 trials. The one miss (`ts-write-tests` #3) ended on a failing test run the grader nonetheless passed.
- Report: [`examples/bench/2026-09-24/llamacpp-mimo-q8_0-evidence/report.md`](examples/bench/2026-09-24/llamacpp-mimo-q8_0-evidence/report.md).

**Targeted re-runs (same model):**

- `ts-feature-lru` with episodic reset (D31): 0/3, same as before. The reset fired in 1 of 3 trials; failures were rarely consecutive enough to trigger it, and the trial where it fired still hit the 20-turn limit.
- Horizon suite, `py-optimal-scheduler` (provably optimal DAG scheduling; 29 hidden checks; greedy list scheduling scores 22/29): 0/2, partial score 0/29. Both trials ended after 3-4 turns because a reply hit the output cap mid-reasoning and the loop treated that as the end of the run. That was a harness bug, fixed in D32. Re-run with the fix: the run survived two cutoffs and a repetition cut, then hit the 45-minute limit after 6 turns without writing code (score 0/29). At ~7 minutes of reasoning per turn, this task is beyond what this 9B model finishes in the time limit; the suite now measures that instead of a harness failure.

### 2026-09-25: head to head with Hermes Agent and dsh on LFM2.5-2.6B

Same model (`DavidAU/LFM2.5-2.6B-Qwen3.8-Turbo-Brilliance-Power-X12-NEO-MAX-GGUF:Q8_0`), same llama-server, same core tasks, hidden graders and time limits, 3 trials each:

Five trials per task (40 each), ah at `9700548`:

| harness | trials passed (95% CI) | tasks solved ≥1 | prompt tokens |
|---|---|---|---|
| ah | **24/40 (45%–74%)** | 6/8 | 14.50M |
| dsh 0.1.1-rc.2 | 13/40 (20%–48%) | 4/8 | not recorded |
| Hermes Agent 0.21.3 | 10/40 (14%–40%) | 4/8 | 20.47M |

ah beats Hermes significantly (non-overlapping intervals) and leads dsh (intervals overlap by 3 points, so that lead is not yet significant). Earlier three-trial runs:

Later build, same model and suite: ah at `246e7e9` (2026-09-26) passed **17/40** ([results](examples/bench/2026-09-26-lfm-t5/)). No task difference is significant at 5 trials, but the lead over dsh is not supported by that number. At `a906755` (2026-09-27) it passed **21/40** ([results](examples/bench/2026-09-27-lfm-t5-a906755/)), also not significantly different from 24/40.

| harness | trials passed (95% CI) | tasks solved ≥1 | prompt tokens |
|---|---|---|---|
| ah `8cf94ee` | 14/24 (39%–76%) | 5/8 | 8.12M |
| ah `0eb3f99` | 12/24 (31%–69%) | 5/8 | 3.84M |
| dsh 0.1.1-rc.2 | 9/24 (21%–57%) | 4/8 | not recorded |
| Hermes Agent 0.21.3 | 7/24 (15%–49%) | 3/8 | 12.30M |

ah is highest (14/24 at `8cf94ee`, 12/24 at `0eb3f99` with 3.2× fewer prompt tokens than Hermes), and the intervals overlapped at 3 trials per task; the five-trial run above settles it against Hermes. On the horizon suite nobody passed a trial at this model size, and ah earned the most partial credit (13 of 58 scheduler checks, against 5 for Hermes and 0 for dsh). The fixes this run led to (D39 to D42), the before/after numbers and every raw result are in [`examples/bench/h2h-2026-09-25-lfm/`](examples/bench/h2h-2026-09-25-lfm/README.md). An earlier head-to-head on Qwen3.8-27B was a three-way tie on the core suite (ah 24/24, dsh 24/24, Hermes 23/24).

**Long horizon on Qwen3.8-27B (2026-09-26):** on `ts-sql-engine` (an SQL engine from a spec, graded against SQLite on 61 checks, 60-minute limit) ah passed 33/61 and 32/61 hidden checks, Hermes 0/61 and 7/61. Every trial hit the time limit; two trials each. [`examples/bench/h2h-2026-09-26-27b-sql/`](examples/bench/h2h-2026-09-26-27b-sql/README.md).

**Comparison with other harnesses:** Claude Code, Codex, OpenCode, Aider and Pi have not been run here; `ah` is not shown to be better than them. Published evidence on harness effects, and what a fair comparison would need, is collected in [`docs/COMPARISON.md`](docs/COMPARISON.md).

Raw results, per-trial logs and Markdown reports: [`examples/bench/`](examples/bench/). Reproduce with the commands in each report.

## What makes it different

| | typical harness | ah |
|---|---|---|
| Local runtime setup | hand-written base URL per runtime | port scan + API fingerprint; `ah doctor` |
| Ollama context | server default (4k-32k by VRAM), silent front truncation | explicit `num_ctx` from GGUF KV geometry and free memory; stable per model to avoid reloads; truncation detector forces compaction |
| Tool calls as text | lost (model "answers" instead of acting) | recovered from 12 formats; text protocol for models without tool support |
| Server quirks (`max_tokens`, effort values, template errors) | fail | learned from the error, persisted per model |
| Telemetry | tokens, maybe cost | + TTFT, prefill/decode tok/s, KV reuse, load time, GPU util, memory, energy per turn; OTLP |
| Benchmarks | none, or external | built in, sandboxed, hidden graders, pass@k/pass^k/Wilson, ablation, throughput |
| Media | none | image generation + procedural 3D modelling as agent tools |
| MCP tool cost | often every schema in every request (Hermes has lazy `tool_search`) | deferred: one `mcp` tool + index (42 tools: 6,329 to 1,348 tokens), schema on first bad call |
| Stopping on a goal | the model marks it done through a goal tool (dsh), or a model judges the agent's last reply (Hermes, up to 4,000 characters, plus shell gates the user adds) or the conversation (Claude Code's `/goal`) | `/goal` judge re-runs the detected check and reads the diff by default; a failing check always means "not met"; BLOCKED ends the run instead of spending turns |
| Repeated tool mistakes | re-made every session | tool-error coaching: a model's recurring error classes become up to 3 prompt hints; zero tokens for a clean model (gain not yet measured) |
| Edit slips | fail, retry | copied line numbers / `>` markers stripped, "already applied" detected, root-echo paths resolved |
| Other harnesses | n/a | `ah bench run --agent-cmd` grades them on the same sandbox and hidden tests (`scripts/h2h.sh`) |
| Request arguments | fixed by the harness | any request-body field per provider, model, preset or call (`--param options.num_gpu=40`, `null` removes one) |
| Look | fixed theme | light/dark/system, accent presets or custom, uploaded wallpaper (opacity/blur/dim), ⌘K palette; user run presets (`-p NAME`) |

## Documentation

- [docs/ARCHITECTURE-NEXT.md](docs/ARCHITECTURE-NEXT.md): the Aletheia loop (evidence-gated completion, memory and context)
- [docs/COMPARISON.md](docs/COMPARISON.md): published harness comparisons and where `ah` stands

- [Architecture](docs/ARCHITECTURE.md)
- [Runtimes, providers and models](docs/RUNTIMES.md)
- [Benchmarking](docs/BENCHMARKING.md)
- [Telemetry](docs/TELEMETRY.md)
- [Image generation and 3D](docs/MEDIA.md)
- [Security model](docs/SECURITY.md)
- [Configuration](docs/CONFIG.md)
- [Design decisions](docs/DECISIONS.md)
- [Research: local LLM harnesses](docs/RESEARCH-LOCAL.md) · [Research: APIs and prior art](docs/RESEARCH.md)
- [Roadmap](docs/ROADMAP.md)

## Development

```bash
bun test            # unit + integration tests (no network, no models needed)
bun run typecheck
bun run bench:offline   # the suite against scripted reference solutions
bun run release         # CLI binaries for every OS, macOS .dmg, Windows .zip, SHA256SUMS
```

License: MIT.
