# Design decisions

Each entry: the decision, the alternatives considered, and why.

## D1. Runtime: Bun, TypeScript, one runtime dependency

- **Chosen:** Bun 1.4 (TypeScript executed directly, `bun:sqlite`, `bun test`, `Bun.serve`, `bun build --compile` for a single `ah` binary).
- **Rejected:** Node 22 with type stripping (works, but no bundled SQLite driver without a flag, no single-file compile), Python (weaker streaming/TUI story, slower cold start for a CLI).
- **Why:** the harness must be an installable application. `bun build --compile` produces one self-contained executable; SQLite, HTTP server and test runner are built in, so the only runtime dependency is `@anthropic-ai/sdk`.

## D2. Provider-neutral message model

- All adapters convert to and from `src/core/types.ts` (`Message`, `ContentBlock`, `StreamEvent`, `Usage`). The agent loop, telemetry and benchmarks never see vendor wire formats.
- Five adapters cover everything: `anthropic` (official SDK), `openai-compatible` (raw fetch; OpenAI and ~15 gateways/local servers), `gemini` (native REST), `ollama` (native REST), `mock`.

## D3. Anthropic through the official SDK, others through fetch

- Anthropic's own guidance is to use the official SDK and its typed errors and helpers (`stream().finalMessage()`), not an OpenAI-compatible shim.
- Other vendors are reached with `fetch` because their wire formats are stable and small and pulling four more SDKs would bloat the compiled binary.

## D4. Anthropic request shape

- Thinking mode and effort levels come from the Models API (`capabilities.thinking.types.{adaptive,enabled}`, `capabilities.effort.*`), cached per model, never from model-name patterns. Adaptive thinking plus `output_config.effort` when supported; `budget_tokens` (clamped to `[1024, max_tokens - 1024]`) only for models whose capabilities list budget thinking without adaptive.
- `eager_input_streaming: true` on every client tool (streamed requests), so large `write_file` bodies stream instead of arriving in one burst. Consequence: the SDK's tolerant parser can produce truncated inputs, so every tool input is schema-validated before running (D7), and `max_tokens` turns with tool calls are never executed.
- Server-side refusal fallbacks (`fallbacks: "default"`, beta `server-side-fallback-2026-07-01`) are sent by default; if the API rejects them for a model or account, `ah` drops them and remembers. Opt out with `serverFallbacks: false`.
- Top-level `cache_control: {type: "ephemeral"}` enables automatic prompt caching. The system prompt is byte-stable within a session (sorted tool list, day-granularity date) so the cached prefix keeps hitting.
- No assistant prefill and no forced `tool_choice` (both rejected by current models).

## D5. OpenAI-compatible divergences are learned, not tabulated

Servers that claim compatibility disagree on parameters (`max_tokens` vs `max_completion_tokens`, `reasoning_effort` vs `reasoning: {effort}`, `stream_options`, accepted effort values). There is no per-vendor table. The adapter starts from one default wire format and, when a server rejects a request with a 400 (or a 500 raised by a chat template) that names one of these parameters, corrects the format, retries (max 3), and persists the learned format per `provider:model` in SQLite. Example observed live: a Qwen3.8 GGUF chat template raised `Unexpected reasoning effort high. Supported types are xhigh (default), medium, and low`; `ah` learned `[xhigh, medium, low]` and maps requests to the nearest value. Template exceptions are marked non-retryable (retrying the same request cannot succeed).

## D6. Normalised usage semantics

`Usage.inputTokens` **includes** cache-read and cache-write tokens; `outputTokens` **includes** reasoning tokens. Anthropic reports cached tokens separately, so its adapter adds them; OpenAI and Gemini already include them. Cost is then `uncached*in + cacheRead*cr + cacheWrite*cw + output*out`. Unknown pricing yields `null`, never an estimate.

## D7. Error contracts between providers and the loop

- `ProviderError.retryable`: 408/409/429/5xx and connection errors. The loop retries with exponential backoff and jitter (max 3).
- `ProviderError.code = "invalid_tool_json"`: tool-call arguments could not be parsed. The loop re-issues the turn (no backoff), at most 2 consecutive times. There is no in-band sentinel; the adapter throws.
- `ProviderError.code = "context_overflow"`: HTTP 400 whose body matches a context-limit pattern. The loop forces summarising compaction and retries the turn once.
- `stop_reason = refusal`: the run ends with outcome `refusal`; tools from that turn are not run.
- `stop_reason = max_tokens` with tool calls: tools are never run (a truncated input can parse as a valid partial object). The turn is retried once with double `max_tokens`, clamped to the model's output cap.

## D8. Ollama `think` is capability-gated

Sending `think` to a model without the `thinking` capability returns HTTP 400. The adapter reads `/api/show` capabilities (cached per model) and only sends `think` when supported.

## D9. Tools are validated, confined and permission-gated

- Every tool input is validated against its JSON Schema before execution; failures go back to the model as `is_error` tool results.
- All paths are confined to the workspace root, including symlink escapes (realpath of the deepest existing ancestor).
- `edit_file`/`multi_edit` require a prior `read_file` in the session; `write_file` refuses to overwrite unread files.
- Permission modes: `ask` (writes need approval), `auto`, `read-only` (write tools hidden and blocked). Dangerous shell patterns (sudo, `rm -rf /`, force push, `curl | sh`, ...) need approval in every mode.
- `web_fetch` refuses loopback, link-local and private addresses (SSRF guard).

## D10. Telemetry is loop-side, SQLite is the source of truth

The loop emits a typed `AgentEvent` stream (`src/agent/events.ts`) with TTFT measured at the first streamed delta. Sinks fan out from one handler: SQLite (WAL), JSONL, OTLP/HTTP JSON, CLI renderer, web UI (SSE). Benchmark trials write to the same `runs` table with bench columns set, so there is one store.

## D11. OTLP hand-rolled, not the OpenTelemetry SDK

The OTel JS SDK is ~20 packages. The OTLP/HTTP JSON trace schema is small and stable, so `ah` builds `resourceSpans` directly with GenAI semantic-convention attributes (`gen_ai.system`, `gen_ai.request.model`, `gen_ai.usage.*`, `gen_ai.tool.name`). Metrics are derived from SQLite; OTLP metrics export is roadmap.

## D12. Model discovery merges live sources only

`models.dev/api.json` (pricing, limits, modalities), OpenRouter's catalog, and each discovered runtime's own listing (`/api/tags` + `/api/show`, `/v1/models`, `/props`, LM Studio `/api/v0/models`). Cached in SQLite (24h; runtime listings 1h). There is **no built-in model table**: offline with an empty cache, `ah` knows exactly the models its local runtimes report. Model kinds come from declared output modalities or runtime capabilities, never from name patterns. For local runtimes, runtime-reported metadata (context, capabilities, KV geometry) beats catalog fuzzy matches.

## D13. "Modeling" means 3D model generation

The request says "built in image gen modeling must included". Read as: image generation **and** 3D modelling are built in. Both are local-first: image backends are discovered (ComfyUI, stable-diffusion.cpp / A1111 `sdapi`, Ollama image models when a real request succeeds) with cloud image APIs as optional extras. 3D uses a keyless **procedural** backend (the language model writes a structured scene, `ah` compiles it to GLB/glTF/OBJ/STL and renders a PNG preview) and a text -> image -> image-to-3D pipeline for user-configured local servers (Hunyuan3D, TRELLIS).

## D14. Benchmarks grade with shell commands in a sandboxed copy

A task is a fixture + prompt + grader command (exit 0 = pass). Each trial copies the fixture into a fresh directory, runs the agent confined there, then runs the grader. This makes tasks deterministic, model-agnostic and runnable offline against scripted mock solutions (which prove harness plumbing, not model quality).

## D15. Repository visibility: private

The GitHub repository is created private. Private to public is reversible; public to private is not (content may already be cached or indexed).

## D16. Local-first

`ah` (Aletheia Harness) targets models served on the user's machine first: Ollama, llama.cpp `llama-server`, MLX servers, LM Studio, vLLM/SGLang, ComfyUI. Cloud providers are optional extras. Every design choice below follows from what local runtimes actually do (see `RESEARCH-LOCAL.md`).

## D17. What "no hardcoding" covers

- **Removed:** model lists, prices, default model ids, provider/vendor presets (base URLs, ports, env var names, wire flags), model-name regexes for capabilities, provider alias maps.
- **Replaced by:** runtime discovery (listening ports + API fingerprints), models.dev provider metadata (`api`, `env`, `npm` -> adapter), Anthropic Models API capabilities (`thinking.types`, `effort`), runtime capabilities (Ollama `/api/show`, llama.cpp `/props`), learned wire formats, user config.
- **Kept on purpose:** the handful of wire protocols `ah` speaks (Anthropic Messages, OpenAI Chat Completions, Gemini, Ollama native) and the API signatures used to fingerprint runtimes; safety rules (dangerous shell patterns, SSRF ranges); repository conventions (ignored dirs, instruction file names). These are protocol implementations and policy, not model or vendor data.
- **Tunables with defaults** (memory fraction, minimum agent context, compact-tools ratio, turn limits) live in config and are documented, not scattered in code.

## D18. Runtime discovery over presets

Candidates: config endpoints, localhost URLs in `*_HOST`/`*_BASE_URL`/`*_ENDPOINT` env vars, and every locally listening TCP port (`lsof`, or `ss` on Linux). Each candidate gets a liveness check then all fingerprint probes in parallel; the most specific match wins (Ollama `/api/version` > llama.cpp `/props` > ComfyUI `/system_stats` > `sdapi` > LM Studio > generic `/v1/models`). Identical listeners (same kind, version and models) are deduplicated. Measured: ~1.2 s on a machine with 30 listening ports.

## D19. Context window sizing for local models

Order: runtime-fixed context (llama.cpp `n_ctx`, LM Studio loaded context, **Ollama model already resident per `/api/ps`**) > user config capped by the trained maximum (`<arch>.context_length`) > trained maximum; then capped by memory: `(total * fraction - weights - other GPU allocations) / kv_bytes_per_token`, where `kv_bytes_per_token = 2 * layers * kv_heads * head_dim * bytes_per_element` from GGUF metadata. Rounded down to a power of two and persisted per model, because Ollama reloads the model whenever `num_ctx` changes. `num_ctx` is always sent explicitly (Ollama otherwise truncates silently). A truncation detector compares the runtime's reported prompt tokens with `ah`'s estimate and forces compaction.

## D20. Tool surface follows context and backends

Tools declare `available(ctx)` (media tools need a backend, `git_status` needs a repo) and `optional`. Unavailable tools are never offered; when the window is small relative to prompt + tool definitions (`compactToolsRatio`), optional tools are dropped. Observed motivation: a 0.6B model called `generate_3d` with no backend configured.

## D21. Lessons from live verification

Bugs that only appeared against real local runtimes, each now covered by a test:

- **Bun's implicit 300 s `fetch` timeout** killed long local prefills and requests queued behind other clients (measured: aborts at 300 123 ms). Model streams use `timeout: false`; cancellation is by AbortSignal only.
- **Errors inside an SSE stream** (`data: {"error": {"code": 500, "message": "Compute error."}}`) were read as an empty answer and counted as a completed run. They are now retryable `ProviderError`s, and an empty reply is always an error.
- **Chat templates enforce their own parameter values** (`Unexpected reasoning effort high. Supported types are xhigh, medium, and low`); learned per model (D5).
- **Runtimes spawn internal servers**: Ollama's per-model llama.cpp runner listens on a random port and answers `/props`. Listeners whose parent process is a runtime of a different kind are skipped; same-kind parent/child listeners are merged.
- **Busy servers answer slowly**: fingerprint probes use a 2.5 s timeout so a llama-server busy with a long prefill is still discovered.
- **Reasoning models with thinking disabled reason in the content** and never reach the JSON; the 3D designer lets them think in their own channel and constrains the answer with a JSON schema (`responseSchema` → Ollama `format`, OpenAI `response_format`).
- **Every request to a local runtime must carry the context window.** One `ah 3d` call without `num_ctx` made Ollama load qwen3:4b at its 256k default (43 GB resident); the next benchmark reused that "resident" context and the runner crashed (`unexpected EOF`). Context resolution is now one function used by every path (agent, 3D, throughput, web app), and a resident context is reused only if it fits the memory budget. In-stream runner errors are retryable.
- **Never benchmark two runtimes concurrently on shared unified memory.** Running an Ollama benchmark and ComfyUI next to a 27B llama-server that another client was also driving preceded that server getting stuck in `Compute error.` for every request. Benchmarks are now run one runtime at a time.

## D22. Edits tolerate indentation slips; empty turns are nudged

Observed on qwen3:4b: six consecutive failed `edit_file` calls because `old_string` used 4 spaces or a tab where the file had 2, and turns that ended with only hidden reasoning (no reply, no tool call). Now:

- `edit_file`/`multi_edit` try an exact match first; if none, a line-by-line match ignoring leading/trailing whitespace. A unique match is applied with `new_string` re-indented to the file's actual indentation, and the tool result says so. Ambiguous matches are still rejected. CRLF files keep CRLF.
- A miss returns the closest file lines with line numbers, so the next attempt can copy the exact text.
- A turn with neither text nor tool calls gets a continuation message (at most twice per run) instead of being reported as a completed task.

## D23. Tool subprocess hygiene

Found during the MiMo baseline run: `npx vitest run 2>&1 | tail -30` outlived both the 120 s command timeout and the 900 s trial limit, because killing `sh` left `npm exec` → `node` → vitest workers holding the pipe open. The same process listing showed that commands inherited the harness's full environment, including session tokens. Commands now run with credential-like variables removed, and timeouts/aborts kill the entire process tree and stop waiting on the pipes one second later.

## D24. Serve and sample models the way their authors recommend

Models are served with the command from their model card (`llama serve -hf ggml-org/MiMo-V2.6-Distill-Qwen-9B-GGUF`, `optiq serve --model mlx-community/...`), and `ah` applies the card's generation settings itself: it resolves the Hub repo from the runtime's model id or cache path, reads `generation_config.json` (following `base_model` from quantised repos, e.g. GGUF → `XiaomiMiMo/MiMo-V2.6-Distill-Qwen-9B`: temperature 0.6, top_p 0.95, top_k 20), and sets `chat_template_kwargs.enable_thinking` when the template has that switch (the MiMo card enables thinking). Per-model config overrides both. For runtimes without GGUF metadata (MLX, vLLM), `config.json` supplies the trained context and KV geometry, counting only full-attention layers in hybrid models (MiMo/Qwen3.5: 8 of 32).

Two more robustness features came out of these runs: project facts in the system prompt (the model stopped guessing `deno`/`node` for a Bun project; trial pass rate on the first two tasks went from 3/5 to 6/6), and a repetition guard (one turn otherwise generated for 13 minutes).

## D25. Evidence-gated completion and verdicts (the Aletheia loop)

- **Chosen:** the harness keeps its own ledger of what tool calls actually did (`src/agent/evidence.ts`): files changed since the last passing check, checks passed and failed, and anomalies (failed actions, which are prediction errors against the implicit expectation that an action succeeds). A run that tries to end with changed files and no passing check since is asked once to verify. Every run gets a verdict (`verified`, `failed`, `unverified`, `none`) computed from the ledger, independent of the model's final text. JS/TS writes are syntax-checked in-process and a broken write counts as a failed action.
- **Rejected:** asking the model to emit an explicit prediction with every tool call (extra schema surface lowers small-model tool accuracy); trusting the model's "tests pass"; running the full test suite automatically after every edit (seconds to minutes per edit, and the right command is not always known).
- **Why:** completion and memory in current harnesses rest on the model's own account (see ARCHITECTURE-NEXT.md). One nudge costs one turn; the verdict makes unverified work visible either way. Ablation: `SessionFeatures.evidence = false` (included in `--baseline`).

## D26. Memory: harness-written lessons, trust updated by outcomes

- **Chosen:** SQLite FTS5 store in `~/.ah/memory.sqlite`. Three kinds with prior trust: `lesson` 0.8 (harness-written, only from anomalies resolved inside `verified` runs), `note` 0.5 (model or user claim), `episode` 0.3 (compaction summaries). Recall ranks by `bm25 × trust`, top 5, injected into the user message (not the system prompt, D4). Recalled memories move toward 1 after verified runs and toward 0 after failed ones; below 0.15 they are no longer recalled.
- **Rejected:** embeddings (a second model and a vector index for a store that holds hundreds of short entries; FTS5 is built into `bun:sqlite`); model-curated memory only (the poisoning loop described in arXiv 2608.00017); a separate memory per session.
- **Why a separate file from telemetry:** memory must work with telemetry disabled. Benchmarks switch memory off so trials stay independent.

## D27. MCP client hand-rolled

- **Chosen:** JSON-RPC 2.0 over stdio (newline-delimited) and Streamable HTTP (JSON or SSE replies, `Mcp-Session-Id`, `MCP-Protocol-Version`). Sends the 2025-11-25 `initialize` handshake and the 2026-07-28 per-request `_meta` protocol version; skips `initialize` when a stateless server answers `-32601`. Tools become `mcp__<server>__<tool>`, read-only only when annotated `readOnlyHint` and not `destructiveHint`, optional (hidden in the compact profile), sorted for a stable prompt.
- **Rejected:** `@modelcontextprotocol/sdk` (D1: one runtime dependency; `ah` needs three methods).
- **Why:** users paste existing Claude Desktop / Claude Code `mcpServers` blocks; failures are reported by `ah mcp` and the Extensions page, never fatal.

## D28. Plugins, skills and workspace trust

- **Chosen:** plugins are directories in `~/.ah/plugins` (or a trusted workspace's `.ah/plugins`) with `plugin.json` (or `.claude-plugin/plugin.json` and `.mcp.json`): MCP servers, instructions, a tool module exporting `Tool[]`, a skills folder. Skills follow the agentskills.io layout; only a name/description index enters the prompt and `skill_view` loads a body on demand.
- **Trust:** a repository can ship `.mcp.json`, `.ah/config.json` servers and plugins that start processes or load code. These load only when the workspace is in `trustedWorkspaces` in the user's `~/.ah/config.json` (`ah trust`, or the button on the Extensions page). The project's own config cannot mark itself trusted.
- **Rejected:** a marketplace or registry (discovery from disk covers local use; a registry adds a supply-chain surface); per-session approval prompts for each server.

## D29. Desktop control

- **Chosen:** `screenshot` and `computer` tools backed by what the OS provides, discovered at runtime: macOS `screencapture` + `sips`, CoreGraphics events through `osascript` JXA, System Events for keystrokes; Linux `xdotool` with `grim`/`gnome-screenshot`/`scrot`/`import`. Model text reaches scripts only through argv. Screenshots are scaled to at most 1280 px wide (`AH_SCREENSHOT_WIDTH`) and the model works in screenshot coordinates. `computerUse`: `off` (tools hidden), `ask` (default: every action, screenshots included, needs approval in every permission mode), `auto` (explicit opt-in).
- **Rejected:** `cliclick`/`pyautogui`/native addons (extra installs); Windows support without a machine to verify it on (reported as unavailable instead).
- **Why approval by default:** these actions leave the workspace confinement model entirely, and a screenshot can carry anything on screen to the model's provider. The web console streams approvals (`approval_request` over SSE, answered via `POST /api/approve`, "always allow" per session) and a live view of the latest screenshot.

## D30. Compaction rebuilds context from the task and harness evidence

- **Chosen:** summarising compaction produces `<task>` (verbatim) + `<evidence source="harness">` (`EvidenceLedger.snapshot()`) + `<notes source="model">`. When the only plain user message is the task prompt (one long task), the cut falls before an assistant turn instead, so long single tasks can be summarised at all.
- **Rejected:** model-only summaries (self-report compounding over repeated compactions); keeping the full transcript and relying on elision (overflows on long tasks).
- **Found by:** writing the test for this change. `safeCutIndex` only cuts at plain user messages, so a single-task run of any length never reached the summarise path.

## D31. Episodic reset on a failure streak

- **Chosen:** after `resetAfterFailures` (default 4) consecutive failed actions, the next turn starts from a rebuilt context (D30: task verbatim, harness evidence, model notes) instead of the growing transcript. The ledger, the workspace and the run continue; only the model's view is reset. Off with `evidence: false` (ablation) or `resetAfterFailures: 0`.
- **Rejected for now:** rolling the workspace back to the best checkpoint on a stall. It needs snapshots of the real workspace and deletes work, so it belongs behind an explicit opt-in, measured in benchmark sandboxes first.
- **Why:** in the 2026-09-24 suite run, `ts-feature-lru` failed 3/3 at the turn limit with 4 to 8 failed actions per trial: the model kept editing against its own earlier reasoning. A fresh episode keeps what is true (evidence) and drops the rest.

## D32. Output-cap cutoffs continue the run

- **Found by:** the first horizon trial (`py-optimal-scheduler`, MiMo Q8_0): after 4 turns and 24 minutes a reply hit the output cap while the model was still reasoning, with no tool call, and the loop ended the whole run as `max_tokens`.
- **Chosen:** a reply cut off at the output cap without a tool call gets a continuation message asking for a short concrete next step (at most twice per run, part of `recoveries`). Truncated tool inputs keep their existing handling (retry with a doubled budget).

## D33. Edit and path recovery from measured tool errors

- **Found by:** the telemetry of the 2026-09-23 MiMo-9B core run. 15 of 81 `edit_file` calls failed, against 2 of 44 in the baseline. The causes: `old_string` copied with read_file's `N\t` line prefixes or a stray `>` marker, repeat edits of changes already applied, and paths like `work/<task>/1/file` that repeat the workspace root shown in the prompt.
- **Chosen:** `confine()` drops leading path segments that repeat the root's trailing segments, but only when the root has no such directory. An edit miss is retried once with the copied prefixes stripped (strategy `prefix`, which the result reports to the model). A miss whose `new_string` is already in the file says so. All of this is off with `tolerantEdits: false`.

## D34. MCP revisions and deferred MCP tools

- **Found by:** installing context7. ah put `io.modelcontextprotocol/protocolVersion` into `_meta` on a 2025-11-25 session. Servers that speak both revisions read that key as a 2026-07-28 stateless envelope and reject the request because `clientCapabilities` is missing.
- **Chosen:** legacy sessions send no envelope. A server that does not implement `initialize` (-32601) gets the full 2026-07-28 envelope (version, clientInfo, clientCapabilities) and the matching header.
- **Deferred tools:** four common servers (context7, deepwiki, mcp-server-git, @playwright/mcp) have 42 tools, whose schemas cost 6,329 tokens with the Qwen3.8 tokenizer. That is six times ah's own tool set (1,017). `mcpTools: auto` replaces them with one `mcp` tool (the tool name is an enum) and a one-line index, 1,348 tokens in total. Bad arguments return the schema, so a model pays only for the tools it uses. Verified end to end: the local 27B used context7 through it, and its first bad call recovered from the returned schema.

## D35. Head-to-head through `--agent-cmd`

- **Chosen:** other harnesses run as a shell command in the same sandbox, under the same time limit and hidden grader. ah's runner, statistics and reports are reused; the runner contains no harness-specific code. `scripts/h2h.sh` wires Hermes (isolated `HERMES_HOME`, pointed at the same server) and dsh (headless profile).
- **Constraint:** Claude Code's permission classifier does not let an assistant session start `hermes --yolo` / dsh full-access agents, so the user launches the script.

## D36. Appearance and presets

- **Chosen:** a neutral grey system in light and dark (OS default, user override), Geist type on a 4 px grid. One `--accent-base` feeds a per-theme accent, clamped in lightness for contrast. Colour marks only interaction, selection and outcomes. The ambient canvas, grain and gradient washes were removed (a "vibe-coded" look, per the user). There is a ⌘K command palette, and tables have sticky headers. Lighthouse on the console: Accessibility 100, Best Practices 100. The uploaded wallpaper is one fixed file with a size cap, a magic-byte check and token auth, and the page shows it from a `blob:` URL. Presets are user-defined bundles (model, mode, turns, instructions); none are built in, per the no-hardcoding rule. The console never takes its permission mode from a preset.

## D37. Tool-error coaching (invented)

- **Gap:** harnesses reset what a model is told at every session. Hermes has in-session loop guardrails (`tool_loop_guardrails` in its config) but no cross-session memory of how a given model misuses tools. dsh's CLI bundle had no match for similar patterns.
- **Chosen:** ah already records every tool result per model. Error classes that recur (3 or more times across 2 or more of the model's last 40 runs) become up to three one-line hints in its system prompt. A model with a clean record pays zero tokens. On current telemetry, MiMo-9B gets 3 hints and Qwen3.8-27B gets none. This follows the memory switch, so bench trials stay independent. Measuring the gain needs an A/B run with memory on; that is not done yet.

## D38. Goal, verify, advisor, loop, graph

- **Asked for:** the commands users know from Claude Code (`/goal`, `/loop`, an advisor, a verifier, a code graph), without making ah heavier.
- **Chosen:** one shared reviewer (`src/agent/review.ts`) and one command dispatcher (`src/agent/commands.ts`) used by `ah chat` and the web console.
  - The **judge** behind `/goal`, `/verify` and self-paced `/loop` gets a fresh context: the criterion, the project's check re-run by the harness, `git status` plus `git diff HEAD`, the evidence ledger, and the transcript tail labelled as the agent's account. A failing check means "not met" whatever the model says (D25 applied to stopping). "Not met" sends the judge's reasons back to the model; the goal persists across runs until met or cleared. Claude Code's `/goal` evaluates the condition from the conversation, Hermes' judge reads the agent's last response (plus shell gates the user adds by hand), dsh lets the model complete its own goal through a tool; this judge gets the check and the diff without setup. BLOCKED (needs the user) ends the run and keeps the goal, as Hermes and dsh also allow.
  - The **advisor** is the same reviewer with an advice prompt. It uses `advisorModel` when configured (any `provider/model`, resolved by discovery like every other model), else the session model with a fresh context. The `advisor` tool is offered to the agent only when a distinct `advisorModel` is set, so small models do not pay for a tool that would only ask themselves.
  - **`/graph`** replaces `repo_map` with a `graph` tool (methods are recognised only when the line ends in `{` after a parameter list, so call statements in Python or semicolon-less JavaScript stay references; found by cross-checking the first version): the same declaration outline, plus a symbol's definitions, every reference attributed to its enclosing function or method (callers), and the declared functions its body calls. Language-agnostic declaration matching, no parser per language, no index on disk.
  - **`/loop`** is a few lines over `agent.run`: fixed interval until stopped (or N runs), or back to back until the judge says done.
- **Rejected:** a separate verifier agent with its own tool loop (a second loop to maintain; the check plus the diff carries the signal), a persistent graph database (the scan is fast enough for repositories of a few thousand files; `ponytail:` note in `graph.ts`).
- **Found while benchmarking:** a llama-server restart during a trial dropped the connection mid-stream ("socket connection was closed unexpectedly") and ended the trial as `agent_error`, because only connect-time failures were retryable. Stream read errors are now retryable `unavailable` errors too (`sseData`, `ndjson`).

## D39. Three more small-model slips (LFM2.5-2.6B bench)

- **Found by:** tool errors in the 2026-09-25 LFM2.5-2.6B core-suite run (ah at `85cc190`, 24 trials, 215 tool errors, counted from telemetry): 66 of 97 `bash` errors were `timeout_ms` under the 1000 ms minimum (the model passed seconds); 90 of 118 file-tool errors were "path escapes workspace" on absolute paths that rebuilt the workspace root wrong (dropped the trial directory, `.../rust-fix-compile-and-logic/Cargo.toml` for root `.../rust-fix-compile-and-logic/1`, or mixed in the suite directory); 3 `read_file` calls named a directory. The first two classes are 156 of the 215 errors (73%).
- **Chosen:** `timeout_ms` under 1000 is read as seconds. An absolute path outside the root whose tail exists inside it resolves to that file (longest tail first; still confined, and a tail that does not exist still errors). `read_file` on a directory returns its listing. Each turns a wasted turn into the result the model wanted.
- Found in the rerun at `ac30c5f`: a model globbed the root's parent directory 13 times against a bare escape error. A path above the root now gets "the workspace root is X; use \".\"", and an escaping path to a file that does not exist yet names the relative path to create it.
- An absolute path near the root that still escapes (the file does not exist anywhere under it) gets an error naming the workspace root and the relative path that was tried, instead of a bare "path escapes workspace" the model kept retrying.
- **Note:** the path rule can read a different file than the one named (`/etc/passwd` becomes `<root>/passwd` when that exists). It never leaves the workspace; like D33, it does what the model meant inside the only place it may act.
- **Cost of D38's `graph` tool:** 41 more schema tokens than `repo_map` (1,137 to 1,178 for the default tool set, LFM2.5 tokenizer); the compact profile is unchanged (799).

## D40. Bench trials run alone

- **Found by:** the LFM2.5-2.6B trace of `rust-fix-compile-and-logic` #3. The sandbox was `work/<task>/<n>`, so `ls ..` showed the other trials; the model dropped the trial number from the root, read `work/<task>/1/src/lib.rs` and ran `cargo build` inside trial 1's directory. A later trial could have copied an earlier trial's solution. This applied to every harness and every earlier run.
- **Chosen:** each trial works in a fresh private directory, `$TMPDIR/ah-trial-XXXX/<task-id>`: the root ends in the task name, and its parent holds nothing else. After grading, kept trials (failed, or `--keep-workdirs`) move to `work/<task>/<n>` as before; external transcripts are written next to them.
- **Effect on published results:** runs before this change (up to build `85cc190`, including the 2026-09-25 LFM2.5 head-to-head) shared the old layout, equally for all harnesses. Passed trials were deleted as soon as they were graded, so a later trial could see earlier *failed* attempts of the same task, never a passing solution; the route was real but could not leak an answer that had already passed.

## D41. Server tool-call parse failures fall back to the text protocol

- **Found by:** dsh's two `ts-sql-engine` trials in the LFM2.5 horizon run ended on llama-server's "The model produced output that does not match the expected peg-native format" (a mid-stream error from llama.cpp's chat parser). Checking whether ah would survive the same output showed it would not: the stream error was a plain retryable 500, so ah retried the same request three times and ended the run.
- **Chosen:** errors whose message says the server could not parse the model's output as tool calls get the code `tool_parse` (streamed or HTTP). The loop then switches the session to the text tool protocol, where ah parses calls itself, and retries the turn. This is the same fallback ah already used when a server reports tool calls but delivers none. It is off with `recoveries: false`.

## D42. Tool arguments as small models write them

- **Found by:** the fair core run (`0eb3f99`, time-only budget): a `go-feature-stack` trial ended `agent_error` on "tool edit_file arguments are not valid JSON" after 5 turns. ah re-issued the same request twice. At temperature 0.1 that reproduces the same broken call, and then the run ended.
- **Chosen:** one shared lenient parser (`lenientJson`) for native tool arguments and the text protocol. It tries a strict parse first. On failure it escapes raw newlines, carriage returns and tabs inside strings (file contents in an edit), and drops trailing commas outside strings (string contents are never touched). If the arguments still do not parse after the two re-issues, the model is told that nothing ran and why, and the run continues (at most twice per run) instead of ending.
- **Checked on the real model:** `go-feature-stack` at `8f187d8`, 3 trials with the time-only budget: no run ended on invalid JSON (before: 2 of 3 did, after 5 turns). All 3 ran to the 10-minute limit (21 to 51 turns) and still failed the task. The feedback path never fired. Whether the lenient parser repaired anything, or the model simply sent valid JSON this time, is not recorded.

## D43. A failing check is not a finish line

- **Found by:** ah's `ts-sql-engine` trial 2 in the LFM2.5 horizon run. At turn 55 the completion gate said the last check had failed. The model replied "The implementation is complete" and the run ended at 832 s of its 3,600 s budget, verdict `failed`. The grader's first line was "src/db.ts does not export class Database". The harness knew the task was not done, and it had 46 minutes left.
- **Chosen:** while the last check is failing, the gate sends the model back up to `gateRetries` more times (default 3). Each time it quotes the check's failing lines (error, fail, assert and traceback lines, else the tail). "No check has run" is still asked once, because "no check applies" is a legitimate answer. Turn, time and budget limits still bound the run. `gateRetries: 0` restores the single ask.
- **Rejected:** unlimited re-asking (a check that cannot pass, such as a missing toolchain, would burn the whole budget), and re-asking on `unverified` (it would override a legitimate "nothing to check").

## D44. The verdict must not count a file write as a passing check

- **Found by:** the D43 horizon rerun. ah's `ts-sql-engine` trial 1 ended with verdict `verified`, while `src/db.ts` did not even build (the grader: "3 errors building src/db.ts"). The model had written the file with `cat > src/db.ts << 'ENDOFFILE' ...`. The ledger classed any shell command containing a check word anywhere as a check, so the heredoc (a SQL engine is full of "test" and "check") counted as a *passing check* and cleared the changed files. The write itself was invisible, because only ah's file tools reported changed files.
- **Chosen:** a shell command is a check only when one of its segments runs a check program. The heredoc body and quoted strings are ignored, and segments whose program only handles text (`cat`, `echo`, `sed`, `grep`, `git`...) do not count; the project's detected test command still counts. In a git workspace, `bash` now reports the files it wrote: files git lists as changed or new, with an mtime at or after the command's start. The ledger treats them like edits.
- **Effect on published results:** "harness verdict agrees with grader" numbers before this change could count such writes as checks. That inflated `verified` whenever a model wrote files through the shell. The pass/fail numbers are unaffected: those come from the hidden graders.

## D45. `run_tests` filters in the runner's own syntax

- **Found by:** the D44 core run. `run_tests` with `filter: "stack"` ran `go test ./... "stack"`; Go read the filter as a package ("package stack is not in std"). The same thing happened to pytest, where a bare word is read as a path.
- **Chosen:** `go test` gets `-run <filter>`, pytest gets `-k <filter>`, and other runners keep the positional pattern (bun, cargo, jest and vitest accept one). This is the runners' documented CLI, not project data.

## D46. New files beside the root

- **Found by:** the D44 core run. In a `ts-feature-lru` trial the model wrote `…/ah-trial-X/src/lru.ts` for the root `…/ah-trial-X/ts-feature-lru` 30 times. The error hint named the root, but the file did not exist yet, so D39's tail rule could not apply, and the model kept retrying.
- **Chosen:** a path under the root's own parent directory, whose directory part exists inside the root, is placed in the root (`src/lru.ts`). Paths further away, or into directories the root does not have, still error with the hint. The path stays confined to the workspace.

## D47. Deleting the workspace needs approval

- **Found by:** the 5-trial head-to-head at `9700548`. In a `go-feature-stack` trial the model ran `rm -rf <workspace root>` in auto mode, deleting `go.mod` and the task. It then spent the rest of the trial writing files into a directory that no longer existed.
- **Chosen:** a recursive `rm` whose target is the workspace root or one of its ancestors (`.`, `..`, the absolute root) is dangerous: it needs approval in every mode, like `rm -rf /`. `rm` must be the program, not an argument to `echo`; deleting subdirectories (`build`, `node_modules`) is unaffected. In a benchmark trial, approval is never granted, so the model gets a denial instead of an empty workspace.

## D48. Runtime refs survive another server stopping

- **Found by:** the 27B long-horizon run. With llama-servers on :8080 and :8081, the 27B was `llamacpp-8081/...`. When the :8080 server went away, discovery renamed :8081 to plain `llamacpp`, and the saved ref no longer resolved ("is not served by a local runtime").
- **Chosen:** keys stay as before (first server of a kind gets the bare kind), and every runtime also answers to `<kind>-<port>` for lookups (`get`, `has`). Listings do not show the alias twice.

## D49. Desktop release: a launcher around the CLI, not a second app

- **Asked for:** `.dmg` and `.exe` downloads that a user with no prior knowledge can open.
- **Chosen:** `scripts/release.ts` cross-compiles the same `bun --compile` binary for macOS, Linux and Windows (the web UI and fonts are embedded, so the binary needs no files beside it). `ah.app` is a launcher that opens a Terminal window running `ah serve --pick`: a native folder dialog, then the browser. Closing the window stops the server, so no hidden process keeps running. Windows gets the same flow through `Start ah.cmd`. No Electron or webview shell: it would duplicate the web app and add a large runtime for no new capability.
- **Limits:** ad-hoc signed (first launch: System Settings > Privacy & Security > Open Anyway); the launcher writes its Terminal script at launch time and runs `open -a Terminal` on it (a shipped `.command` file is refused when quarantined, and scripting Terminal needs an automation permission prompt); the Windows launcher and its folder dialog are untested on a real machine.

## D50. Commands say when to use them

- **Asked for:** a user should understand the commands without reading docs.
- **Chosen:** each built-in command carries a "use when" line, shown in the web console's `/` autocomplete and in `/help`. After a chat task, the harness suggests one command from what it observed (not from the model's account): `/goal` after the turn limit, `/verify` when files changed with no check after the last edit, `/advisor` when a check still fails or most tool calls failed. `ah run` output does not change, so benchmark event streams stay the same.

## D51. Syntax check after writes covers more languages

- **Found by:** roadmap item 7. The post-write check parsed only JS/TS in-process, so a broken Python, Go, shell or JSON edit surfaced turns later, in a test run or at grading.
- **Chosen:** `.json` and `.jsonc` are parsed in-process with `Bun.JSONC` (comments and trailing commas pass: tsconfig, eslint and deno configs allow them, and a false warning would count as a failed action). Python (`ast.parse`), Go (`gofmt -e`), Ruby (`ruby -c`), PHP (`php -l`) and shell (`bash -n`) get the file text on stdin from their own parser, only when the binary is installed, with a 5 s cap (a timeout reports nothing). These are parses, not builds: milliseconds, no writes (`ast.parse`, not `py_compile`, so no `__pycache__`). The warning text is unchanged, so the evidence ledger counts it as a failed action as before.
- **Rejected:** `cargo check`, `go vet`, `tsc` after every write: seconds to minutes per edit, and type errors mid-refactor are expected. Those stay with `run_tests` and the completion gate.

## D52. A repeat read of unchanged lines returns a pointer

- **Found by:** event logs in `~/.ah/events` (2026-09-23 to 26, bench and chat runs): 217 of 2,330 `read_file` calls repeated an earlier call with the same arguments in the same run, with no edit, write, `bash` or compaction between them (102 of 336 runs). Each copy costs its full size in context and adds nothing.
- **Chosen:** `read_file` keeps a hash of each result by path and range. When the same range reads back identical, the result is one line saying it is unchanged since the last read and to act on it. Any change to the file, or another range, returns content as before. The cache is cleared whenever history is rewritten (both compaction strategies) and when an agent is created, so a pointer never refers to a result the model no longer has.
- **Rejected:** caching across a compaction (the earlier result may be elided or summarised away); per-file instead of per-range keys (a model paging through a file would get pointers for new pages).
- **Checked on a real model** (core suite, LFM2.5-2.6B, `246e7e9`, `examples/bench/2026-09-26-lfm-t5`): 103 of 424 reads were answered with the pointer; no loop (the longest run of consecutive pointers was 4).

## D53. Directory lookups above the root look in the root

- **Found by:** `~/.ah/events` for 2026-09-25: 222 "path escapes workspace" errors, most of them `glob` and `list_dir` on the root's parent (`…/ah-trial-X` for a root `…/ah-trial-X/<task>`, the D40 layout), repeated up to 25 times in one trial although the error named the root.
- **Chosen:** `list_dir`, `glob`, `grep` and `graph` given the root or any ancestor of it (absolute or `..`) look in the root, and the result starts with one line saying the path is above the workspace and which root was used. Result paths stay relative to the root, as before. File tools (`read_file`, edits, writes) keep the error: a file path above the root names a real file the agent must not touch.
- **Checked on a real model** (same run): "path escapes workspace" fell from 1.49 to 0.15 per run.
- **Also:** an `edit_file` with identical `old_string` and `new_string` (51 errors in the same logs, often retried) now says what `new_string` must be and that an already-applied change is done.

## D54. An edit miss names the line that differs

- **Found by:** `~/.ah/events` for 2026-09-25 (real-model runs): 143 "old_string not found" errors. 110 had a multi-line `old_string`; in 76 of those its first line was in the file. The model started at the right place and misremembered a later line, but the error listed three loosely similar lines and never said where the block went wrong, so the same edit was often retried unchanged.
- **Chosen:** for a multi-line miss, find the file position where the most leading `old_string` lines match (ignoring whitespace), name the first differing line (what the model wrote, what the file has), and show the real block, numbered, to copy from (at most 40 lines). Single-line misses keep the closest-lines list. The coaching lesson for edit misses matches both forms.
- **Checked on a real model** (same run): the new form answered 18 of 47 misses. The miss rate itself did not change (1.15 per run both days), so the message does not yet prevent misses; whether it shortens recovery is not measured.

## D55. Choices are picked, not typed

- **Asked for:** the user should not have to remember model refs or argument forms.
- **Chosen:** the console's model field is a `<select>` of the models ah discovered (local runtimes first, file-path ids shown by file name, full ref on hover); a configured model that is not found right now stays selectable and says "not found now". After `/advisor `, `/loop ` or `/graph `, the `/` menu lists the argument's real options: discovered models and `off`; intervals and a run count; workspace files. Picking inserts the full value. `/goal` and `/verify` take free text by nature. In Settings, the model refs (`defaultModel`, `advisorModel`, `model3d`, `imageModel`) are the same kind of picker, filtered to chat or image models.
- **Terminal:** `ah chat` completes the same with Tab: commands, discovered local models and `off` after `/advisor`, intervals after `/loop`, files after `/graph` (prefix match, as readline inserts the rest).

## D56. ah starts a local model server from files on disk

- **Found by:** this session. With no model server running, the console offered nothing to pick, and the only way forward was a hand-written `llama-server` command line, which a new user cannot be expected to know.
- **Chosen:** the Models tab lists GGUF files found in the Hugging Face cache (`HF_HUB_CACHE`/`HF_HOME`) and LM Studio's folders (mmproj files, later split parts and unfinished downloads skipped) and offers one button, "Start model server". It spawns a single llama.cpp router (`llama-server --models-preset <ini> --models-max 1 --jinja`, free port): the preset lists the files, llama.cpp's own download cache (`--cache-list`) adds the rest without duplicates, and a model loads on its first request, one at a time. Context size is left to llama.cpp's memory fit (`--fit`, its default). Existing discovery picks the router up, so the console and settings pickers list its models. The console picker says "no model running: start one in Models" when nothing is available. The server dies with ah, as D49: Ctrl-C and a closed terminal reach it through the process group, a normal exit through the exit hook, and SIGTERM (`kill`, Activity Monitor) through a handler registered only once a server was started.
- **Rejected:** a per-file `llama-server -m` process (one port and one load per model); passing a client-chosen path to start (the router lists only discovered files, so the endpoint takes no path); downloading models (roadmap #4's other half).
- **Checked live:** `ah run` through the router on LFM2.5-2.6B fixed a failing test with native tool calls. An unloaded router's `/props` (`n_ctx 0`, no template) no longer reads as "no tool support". For loaded models discovery asks `/props?model=<id>` (never for unloaded ones: that request would load them), so the session gets the real window (131,072 here, not a 16,384 guess). Auto-selection counts only loaded router models as resident.

## D57. A failing test the model wrote may be the mistake

- **Found by:** the core run at `246e7e9` on LFM2.5-2.6B. `ts-bugfix-pagination` passed 1 of 5 (4 of 5 at `9700548`). In all four failures the model fixed the off-by-one, then wrote a regression test that also asserted `totalPages` 0 for an empty list (the code returns 1), saw that test fail, and changed the code to match its own test. The hidden grader keeps the original empty-list behavior. The one passing trial had fixed its test instead.
- **Chosen:** the evidence ledger remembers test files the model wrote or changed in the run. When a check fails and its output names one of them, the tool result gets one line: the failure is in a test written in this session; if an assertion expects behavior the task did not ask for, fix the test, and change code only where the task requires. Said once per file per run.
- **Rerun:** `ts-bugfix-pagination` 5 trials on the same server: 3/5 at `9700548`, 1/5 at `246e7e9`, 4/5 at `2fbe019` (with this change). Within noise at 5 trials, and that build did not log the note, so cause is not shown; the note is now part of the logged tool result.

## D58. Compute, don't estimate

- **Asked for:** exact answers to calculations; no invented APIs.
- **Chosen:** one prompt line: arithmetic, dates, sizes and data questions go through `bash` (an installed interpreter) or a test, and an unfamiliar API is checked in its source or docs before use. No calculator tool: `bash` already runs an exact interpreter, and every added tool schema costs every request (the tools are about 2.1k tokens, the prompt about 0.6k, measured this session).
- **Not yet measured** on the bench; prompt changes are judged there.

## D59. The unchanged-read pointer is for recent repeats only

- **Found by:** the two `ts-write-tests` timeouts at `246e7e9` (37 and 44 turns, 600 s each). 7 and 8 of about 40 tool calls were re-reads answered by D52's pointer; the model kept asking for a file whose earlier copy was many results back, got "it is above" each time, and moved on without the content.
- **Chosen:** the pointer answers a repeat only when the same lines were read, unchanged, within the last 3 reads. An older repeat returns the content again: a small model re-reads because the old copy has faded, and refusing it costs a turn without saving the context that turn needed.
- **Measured:** core suite at `a906755`: `ts-write-tests` 3/5 (2/5 at `246e7e9`, 4/5 at `9700548`), overall 21/40; within noise at 5 trials.

## D60. Every harness feature is a switch
- **Asked for:** all features togglable.
- **Found:** the switches existed only as bench ablation flags (`SessionFeatures`); a user could not turn one off, and a session without a preset ignored them unless the caller passed them.
- **Chosen:** one list (`FEATURES` in `config.ts`: key, default, help). The config defaults, the Settings entries (`features.*`, group Features) and the bench `--baseline` all-off set are derived from it. A session merges config, then preset, then explicit options. `features.evidence` and `evidenceGate`, and `features.memory` and `recall.enabled`, are ANDed (the help text says so).
- **Not built:** flipping a feature inside a running session; a change applies to the next session.
- **Checked on a real model** (2026-11-17, LFM2.5-2.6B Q8_0): one session with `parallelTools`, `selfVerify`, `memoryLinks` and `dream` off. Two turns carried 2 calls and none overlapped; no independent check ran although files changed; no `links` row was written; `/memory` and `/dream` said they were off. With the defaults the same task overlapped its reads, was checked, and wrote its links.

## D61. Reads in a mixed batch run together
- **Asked for:** several reads and commands in one turn.
- **Found:** models already do this (`~/.ah/events`, 2026-09-25/26: 885 of 6,433 model responses carried 2 or more calls, 104 carried 4 or more). The loop ran a batch concurrently only when every call was read-only; one edit or `bash` in the batch made all of it sequential.
- **Chosen:** consecutive read-only calls run concurrently; a write runs alone, in call order. Results keep call order. `bash` and `run_tests` are never concurrent with anything: the evidence ledger depends on the order of edits and checks. The prompt line now asks for batching of known calls, not only read-only lookups. `features.parallelTools` off runs every call in turn.
- **Rejected:** sending `parallel_tool_calls` to OpenAI-compatible servers (not checked against each runtime; `params` can set it); concurrent shell commands.
- **Checked on a real model** (2026-11-17, LFM2.5-2.6B Q8_0, llama.cpp b11960): over 17 runs and 147 model turns, 31 turns carried several calls (30 with 2, 1 with 3). Where both were reads, the second started while the first was running; with `parallelTools` off none overlapped. Whether the prompt line raised the share (14% in September, 21% here) is not shown: tasks and build differ.

## D62. Self-verify, at most three times
- **Asked for:** a loop in which the harness verifies its own work, at most 3 times.
- **Found:** the evidence gate re-asks while a check fails (D43) and `/goal` has an independent judge, but a plain run that changed files ended on the model's word once a check had passed.
- **Chosen:** when the model wants to stop and the run changed files, the D38 judge (fresh context, diff, test command re-run) decides. NOT MET sends the model back with the reasons. `selfVerifyRounds` (default 3) is capped at 3 in code. After the last check the model is told once more, a notice records that the task was still not met, and the run ends at its next stop. Skipped when a goal is set (the goal gate judges) and when nothing changed. Outside `auto` mode the judge reads the diff only, so no command runs without approval.
- **No verdict is not a verdict:** a reviewer error, or a reply without a MET / NOT MET / BLOCKED line, ends the run as it would have ended without the check, with a notice. It never fails the run and never sends the model back.
- **`/loop`:** a self-paced `/loop` still judges after each run to decide whether to repeat, so with self-verify on a looped task gets up to 3 checks inside each run plus the loop's own. The cap of 3 is per run.
- **Bench:** off unless `--self-verify`: the judge re-runs the test command (timeout at least 300 s) inside the task's time limit, and earlier runs did not have it. The report records the features a trial runs with (the user's `features` config, then bench flags, then memory, extensions and self-verify as fixed here).
- **Checked on a real model** (2026-11-17, LFM2.5-2.6B Q8_0 as worker and as its own judge, llama.cpp b11960). Three faults found and fixed:
  - The judge prompt ended on the transcript, and the model continued it (the agent's summary, once a tool call) instead of judging: no verdict in 2 of 2 runs. The prompt now ends on the instruction: 9 of the next 10 replies that had to decide carried a verdict line. The tenth was a tool call written as text; that run finished without the check, as designed.
  - Asked only "is the goal met", it answered MET for `/verify src/paginate.ts exports a function named chunk` (no such function). With the goal restated at the end it answered NOT MET for that and for a missing README, and MET for a true criterion.
  - `python3 -m pytest` could not run (pytest not installed) and counted as a failing check, so a finished task was sent back twice. A check that cannot start (exit 126/127, or the interpreter cannot import the module the command names) now decides nothing: the judge is told and reads the diff. Rerun on the same task: no send-back for the missing runner, but that judge reply was the one without a verdict, so the judge deciding from the diff in this case is covered by the unit test only. The evidence gate (D43) still treats such a run as a failed check.
  - A model tuned for tool calls answers a transcript with a tool call whether or not it has one. The verdict is now asked for as a call to a real `verdict` tool (a text verdict is still read; one re-ask in text when neither arrives; a call whose arguments do not parse is no answer, not an error), and the transcript is quoted line by line. After that: 11 of 11 replies carried a verdict.
  - Asked whether a README documented `paginate`, with no README in the workspace, the judge said MET 3 of 3 times: it had the diff but no way to know what else exists. It is now given the workspace file list (first 200 paths) and told that what the evidence does not show is NOT MET. Same session after: 9 of 9 `/verify` answers right (5 false criteria NOT MET, 4 true ones MET).
- **The loop itself, live** (three times, same result): a doc-comment task in a workspace whose test was failing, evidence gate off: check 1 NOT MET (`bun test` fails), the model ran the tests, fixed the off-by-one, check 2 MET. Two rounds, inside the cap.
- **Measured** (`examples/bench/2026-11-17-lfm-selfverify`, five TypeScript core tasks × 3 trials per arm, LFM2.5-2.6B as worker and judge): 9/15 without, 7/15 with, not significant, and not attributable: the check ran in the 8 trials where the model finished its work and in none of the 7 that hit the turn or time limit, and both trials that separate the arms are among those 7. In its 8 trials it gave a verdict every time, MET every time, and sent nothing back; 7 passed the hidden grader, and the eighth failed on behaviour only the hidden tests pin (D57). On this suite it changed no outcome; its cost is one judge call and one more test run per finishing trial.
- **Not covered by that bench:** Go, Python and Rust tasks (`go-feature-stack` has never passed on this model; `py-bugfix-duration` cannot pass grading on this machine until pytest is installed for the Homebrew `python3` 3.15), and a stronger judge (`advisorModel`).

## D63. Memory links
- **Asked for:** a very light graph over long-term memory, reviewable per session.
- **Chosen:** one edge table (`links`: src, rel, dst) in `memory.sqlite`; nodes are plain strings. Edges: session `ran` run, run `verdict` verdict, run `recalled` / `learned` memory, run `changed` file, session `dreamed` memory. Written where the agent already touches memory (recall, settle, `memory_save`, dream), so it works with telemetry off. `/memory` prints the session's map without a model call. Deleting a memory deletes its edges. `features.memoryLinks` off writes nothing.
- **Named** "memory links" and `/memory`: `graph` is the code graph and `cfg.memory` is the GPU memory plan.
- **Rejected:** deriving the map from telemetry events (telemetry can be off and lives in another database); embeddings; using the edges to widen recall (no evidence yet that it helps; the table allows it later).

## D64. Dream
- **Asked for:** the harness dreams to improve itself.
- **Chosen:** `/dream`, and automatically when `ah chat` ends in `auto` mode after at least one run. One model call (the advisor model when set). First it deletes memories whose trust fell below the recall floor (0.15): recall already ignores them, and the output lists their text. Then the session map (D63), the evidence ledger and the transcript tail are distilled into at most `dream.maxNotes` (3) lines, saved as workspace notes and linked to the session.
- **Trust:** dream output is model-written, so it is a `note` (prior trust 0.5, recalled as an unverified claim), never a `lesson` and never global. It earns or loses trust through the verdicts of runs that recall it, like any note. It does not run in read-only mode, and by itself only in `auto` mode, because it writes into future prompts.
- **Once per new work:** a dream needs a run since the last one, repeats within a reply are dropped, and a note memory already holds is not reported as saved. End of input (Ctrl-D, a closed pipe) now ends `ah chat` like `/exit`, so the exit dream and the telemetry flush run.
- **Checked end to end** (2026-11-17, real `ah chat`, throwaway `AH_HOME`, mock model): a task, `/memory`, `/dream`, a second task, end of input. The map, the notes, the `links` rows and the exit dream all appeared. The mock echoes its prompt, so this shows the wiring, not note quality.
- **Not built:** dreaming after `ah run` or in the web console without `/dream` (a console session has no end); bench trials have no memory, so no dream.
- **Checked end to end on a real model** (2026-11-17, LFM2.5-2.6B Q8_0, real session code path, throwaway `AH_HOME`): task, `/memory`, `/dream`, second task. The second task recalled the verified lesson and all three dream notes; `/memory` listed both runs with what each recalled, learned and changed.
- **Found there, fixed** (LFM2.5-2.6B, 6 to 8 dreams of one saved session per variant):
  - Free-form notes narrated the session: 10 of 18 were "the bug was..." or "the fix changed X to Y". Fixed slots (convention, pitfall) replaced the free form.
  - Asked for text, the model answered with a tool call it invented (`write_memory`, `write`, `todo_write`) in 7 of 8 replies, so nothing was saved. The notes are now asked for as a call to a real `remember` tool (the same call written as text is recovered; plain "- " lines are still read). After that 6 of 6 dreams came back in the asked form.
  - A slot for the test command was dropped: the harness detects that itself, and the model filled the slot with a recap.
- **Still true of a 2.6B model:** in those 6 dreams, 3 of 6 conventions were real ("pages are 1-based") and 3 were empty phrases ("TypeScript pagination utility project"); all 6 pitfalls restated the bug the task had fixed, against the instruction. Such notes are recalled as unverified claims and lose trust when runs that recall them fail; a stronger `advisorModel` writes the dream when one is set.
- **Exit dream on a terminal** (pseudo-terminal, real `ah chat`, live model): Ctrl-C while it ran ended the program at once with nothing saved; left alone it finished in 14 s.

## D65. A check whose runner is missing decides nothing; a time limit is its own outcome
- **Seen** (2026-12-16, inbench, Qwen4-35B-A3B Q6_K_XL on Strata, host shell without pytest): on `code-easy-py-wrap` the agent wrote the fix on turn 3, then spent turns 4 to 15 trying to install pytest outside its workspace, and hit the turn cap. The ledger had recorded `python3 -m pytest` as a FAILED check, so the completion gate would have sent it back to "fix the failure" as well.
- **Chosen:** the ledger uses the goal judge's rule (D38, `checkCouldNotRun`): a check that exits 126/127, or whose interpreter cannot import the module the command names, is not a check result. It neither fails nor clears the changed files. Once per run, the tool result tells the model the runner is not installed, that it should not spend turns installing it unless asked, and that it should check the code another way and say the check could not run.
- **Kept:** a missing module the command does not name (the code under test) is still a real failure.
- **Wall clock:** `--wall-timeout` now ends a run as `timeout`, not `max_turns`. A time-capped run was reported as a turn-capped one, which misled the analysis of 45 inbench trials that hit 600 s.

## D66. The wall clock cuts work in flight; compilers are checks; an echoed `$?` is the check's status
- **Seen** (2026-12-16, inbench, Qwen4-35B-A3B, `code-easy-c-rle`, 570 s wall limit): the model ended its turn at 530 s; the goal judge was still running at 600 s and inbench's hard kill left no `run_end`, so a passing run was recorded as an error. The wall limit was only checked between turns.
- **Chosen:** `--wall-timeout` is a deadline signal joined to the caller's: it aborts a model call, judge or tool in flight, and the run ends with outcome `timeout` and a normal `run_end`.
- **Seen in the same run:** `clang ... -o t rle.c test_rle.c && ./t` was never counted as a check (no check word), so after a passing build the completion gate still asked for one; and the model wrote most checks as `...; echo "exit=$?"`, whose shell status is always 0, so three failing test runs counted as passes.
- **Chosen:** compilers (`clang`, `gcc`, `cc`, `rustc`, `javac`, `swiftc`) and `unittest` are check words. When a check command prints `$?` itself, a printed non-zero `exit=`/`status=`/`rc=`/`code=` value fails the check.

## D67. Self-paced `/loop` retries with the judge's defects and names its stop
- **Compared with** "Harness, Loops and Graphs" (delost, 2026-12): a retry should carry the specific defects, the same defect without new evidence should change strategy, and a loop ends accepted, blocked or exhausted. ah's `/goal` gate already did the first (D38); self-paced `/loop` did none of it.
- **Seen:** the loop printed the judge's reason and re-ran the bare task, so the next run never saw it; a BLOCKED verdict printed as NOT MET and ran again; running out of runs ended silently.
- **Chosen:** the next run's prompt is the task plus the judge's reason; a judge that gave no verdict gives no reason, so the bare task runs again. A run with no file-tool edits is told that if its approach changed nothing, it should try a different one (worded as "if": shell edits are not tracked). BLOCKED stops the loop ("loop stopped: blocked, needs you"); spent runs print "loop stopped: exhausted, not met after N runs". Interval loops and `ah run` are unchanged.
- **Checked** with the mock model and a queued judge only (`tests/commands.test.ts`), not on a live model.
- **Graph layer:** built next as `/flow` (D68). ah's `/graph` is a code outline, not a workflow graph.

## D68. `/flow`: a graph of checked steps
- **Compared with** the same article's graph layer: steps are bounded operations, edges say what each produces, a failure invalidates only the affected branch, and state lives outside the transcript so work resumes.
- **Chosen:** `/flow <steps.json>` reads `{"steps": [{"id", "task", "done", "needs"}]}`. The file is checked first (unique ids, known needs, no cycle, non-empty task and `done`). Steps run in dependency order, each through the self-paced `/loop` path (D67): back to back until the judge says `done` holds, BLOCKED, or 3 runs spent. A step's prompt names what its needs already delivered (their `done` contracts), so it builds on them instead of redoing them. A step whose needs are not all accepted waits; independent steps still run.
- **State:** `.ah/flow-state/<file>.json` keeps each step's status and a hash of its definition. A rerun skips accepted steps. A changed step, a new one, or the one `redo <step>` names goes back to pending with everything downstream of it; accepted steps elsewhere stay accepted. Blocked or exhausted steps are tried again.
- **Plan runs are not held to the project's check.** `Agent.run(prompt, { checks: false })` turns off the evidence gate and self-verify for that run. Seen live (Qwen4-35B-A3B): planning in a repo whose tests could not pass yet, self-verify kept sending the model back to make them pass, and it ran and edited around the code it was told not to touch. The plan prompt also says to write only the steps file.
- **Plan:** `/flow <file> plan <goal>` has the agent write the steps file (told the format, small checkable steps, `approve` only for risky ones). The harness parses it; a malformed file goes back to the agent once with the parse error. Nothing runs: the steps are printed for the user to review or edit, then `/flow <file>` starts them.
- **Approval gates:** a step with `"approve": true` is reported blocked until `/flow <file> approve <step>`, which records the approval in the state file and runs the flow. The approval is for that definition: a changed step must be approved again. It works the same in `ah chat` and the web console, with no prompt plumbing.
- **Not built, on purpose: parallel steps.** All steps share one working tree, and the judge reads `git diff HEAD` and re-runs the project's whole check. Two steps running at once would each be judged on the other's half-done edits, and one step's broken intermediate state would fail the other's check. Doing it soundly needs a worktree per step plus a merge, which is far more than ah's commands carry. Independent steps still run when a sibling is blocked.
- **Scheduling:** interval `/loop` now runs a command as well as a task (`/loop 1h /flow steps.json`). Self-paced `/loop` refuses a command (there is no task to judge), and `/loop` cannot run `/loop`.
- **Checked** with the mock model and a queued judge (`tests/commands.test.ts`), and live (2026-12-17, `ah chat`, Qwen4-35B-A3B Q6_K_XL on llama.cpp, throwaway workspaces and `AH_HOME`):
  - Two-step Python flow (`median`, then its tests): both accepted on the first run. A rerun ran nothing; `redo tests` ran only `tests`.
  - `plan` for "add subtract and multiply to calc.py, then tests": 4 valid steps with the right `needs`, only `plan.json` written. With `"approve": true` on the last step, `/flow plan.json` accepted the first three and reported the last blocked for approval; `/flow plan.json approve suite-green` ran it and it was accepted.
