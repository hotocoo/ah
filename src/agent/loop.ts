import { addUsage, emptyUsage, textOf, toolCallsOf, type ContentBlock, type Message, type StreamEvent, type ToolCallBlock, type Usage } from "../core/types.ts";
import { ProviderError, type Provider } from "../providers/provider.ts";
import { addCost, costOf, type Pricing } from "../telemetry/pricing.ts";
import type { ToolRegistry, PermissionMode } from "../tools/index.ts";
import type { ApprovalFn, ToolContext } from "../tools/types.ts";
import { RepetitionGuard } from "./repetition.ts";
import { recoverToolCalls, textProtocolInstructions, toTextProtocol } from "./toolcall-parser.ts";
import { COMPACTION_PROMPT, elideOldToolResults, estimateTokens, renderTranscript, safeCutIndex, stripThinking } from "./context.ts";
import type { AgentEvent, AgentEventHandler, RunOutcome, RunSummary } from "./events.ts";
import { mentionedFiles } from "./mentions.ts";
import { EvidenceLedger } from "./evidence.ts";
import { StuckDetector, stuckNote, type StuckOptions } from "./stuck.ts";
import { fileNode, memNode, renderSessionMap, type MemoryStore } from "../memory/store.ts";
import { dream, type DreamResult } from "./dream.ts";
import { advise, judge, type Judgement, type Reviewer } from "./review.ts";

export interface AgentOptions {
  provider: Provider;
  model: string;
  system: string;
  tools: ToolRegistry;
  toolContext: ToolContext;
  mode: PermissionMode;
  approve?: ApprovalFn;
  maxTurns: number;
  maxTokens: number;
  reasoning?: "off" | "low" | "medium" | "high" | "max";
  temperature?: number;
  sampling?: { topP?: number; topK?: number; minP?: number };
  templateKwargs?: Record<string, unknown>;
  params?: Record<string, unknown>;
  contextWindow?: number;
  maxOutputTokens?: number; // model's hard output cap, from the models registry
  compactTools?: boolean; // offer only core tools (small context windows)
  // "native": structured tool calls; "text": tools described in the prompt and parsed
  // from text, for models/runtimes without native tool calling.
  toolProtocol?: "native" | "text";
  // Recover tool calls written as text when a native call was expected (default on).
  parseTextToolCalls?: boolean;
  // Loop guard, empty-turn nudges and dropped-tool-call fallback (default on).
  recoveries?: boolean;
  contextBudgetRatio?: number;
  pricing?: Pricing;
  budgetUsd?: number;
  maxRetries?: number;
  onEvent?: AgentEventHandler;
  signal?: AbortSignal;
  runId?: string;
  // Completion gate: a run that changed files is asked once to pass a check before it
  // may end (default on). testCommand is the project's detected test command.
  evidenceGate?: boolean;
  testCommand?: string | null;
  // Extra completion-gate asks while the last check is failing (D43).
  gateRetries?: number;
  // Persistent memory: recalled into each request, written from verified lessons,
  // reinforced by run verdicts. scopes[0] is where new memories are written.
  // links: also record what each run recalled, learned and changed (memory links).
  memory?: { store: MemoryStore; scopes: string[]; recallLimit?: number; links?: boolean };
  // Episodic reset: after this many consecutive failed actions, rebuild the context from
  // the task and harness evidence (D31). 0 disables.
  resetAfterFailures?: number;
  // Failures count toward that streak only when their error matches one of this many recent failures.
  failureMatchWindow?: number;
  // Repeated identical (call, result): nudge, then context reset (unset: off).
  stuck?: StuckOptions;
  // Wrap-up note, once, at this fraction (0-1) of maxTurns / wallTimeoutMs used (unset or 0: off).
  budgetNoteAt?: number;
  // Wall-clock cap per run in ms; the run ends gracefully at a turn boundary (unset: none).
  wallTimeoutMs?: number;
  // Second-opinion model for the advisor, /verify and the goal judge (default: this model).
  reviewer?: Reviewer;
  // Run consecutive read-only tool calls of one turn concurrently (default on).
  parallelTools?: boolean;
  // Self-verify: independent checks a run that changed files may get before it ends (0 or unset: none).
  selfVerifyRounds?: number;
  // Dream: notes one consolidation may write to memory (0 or unset: no dreaming).
  dreamNotes?: number;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new Error("aborted"));
    });
  });

class LoopDetected extends Error {}

export const newRunId = () => `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

// The core agent loop: stream a model turn, execute requested tools, feed results
// back, repeat until the model ends its turn, a limit is hit, or the run is aborted.
// History is append-only except during compaction.
export class Agent {
  readonly sessionId: string;
  runId: string;
  messages: Message[] = [];
  private usage: Usage = emptyUsage();
  private cost: number | null = null;
  private turn = 0;
  private toolCalls = 0;
  private toolErrors = 0;
  private firstTtft: number | null = null;
  private changed = new Set<string>();
  private checks = true; // this run is held to the project's check (see run)

  constructor(private o: AgentOptions) {
    this.runId = o.runId ?? newRunId();
    this.sessionId = this.runId.replace(/^run_/, "ses_");
    o.toolContext.readCache?.clear(); // a shared context may hold reads this history never saw
  }

  private runCount = 0;
  private loopRecoveries = 0;
  // Set when the server drops native tool calls; persists for the session.
  private textProtocolFallback = false;

  // Approvals go wherever the current caller listens (the web app has one stream per run).
  setApprover(fn: AgentOptions["approve"]) {
    this.o.approve = fn;
  }

  // Reasoning effort, sampling and output cap can change between runs of a session.
  setGeneration(g: { reasoning?: AgentOptions["reasoning"]; temperature?: number; topP?: number; topK?: number; maxTokens?: number; templateKwargs?: Record<string, unknown> }) {
    if (g.reasoning) this.o.reasoning = g.reasoning;
    if (g.temperature !== undefined) this.o.temperature = g.temperature;
    if (g.topP !== undefined || g.topK !== undefined) this.o.sampling = { ...this.o.sampling, ...(g.topP !== undefined ? { topP: g.topP } : {}), ...(g.topK !== undefined ? { topK: g.topK } : {}) };
    if (g.maxTokens) this.o.maxTokens = Math.min(g.maxTokens, this.o.maxOutputTokens ?? g.maxTokens);
    if (g.templateKwargs) this.o.templateKwargs = { ...this.o.templateKwargs, ...g.templateKwargs };
  }

  setMode(mode: PermissionMode) {
    this.o.mode = mode;
  }

  // Same for cancellation: each run can have its own signal (stop button, Ctrl-C).
  setSignal(signal: AbortSignal | undefined) {
    this.o.signal = signal;
    this.o.toolContext.signal = signal;
  }

  // Steering: a message typed while the agent works. It joins the transcript before the
  // next model request instead of waiting for the run to end.
  private steering: string[] = [];
  steer(text: string) {
    this.steering.push(text);
  }
  private drainSteering() {
    if (!this.steering.length) return;
    const text = this.steering.splice(0).join("\n\n");
    this.task += `\n\nUser update during the run: ${text}`;
    const block: ContentBlock = { type: "text", text: `[User message while you were working] ${text}` };
    const last = this.messages.at(-1);
    // Keep roles alternating: fold into a trailing user message (tool results) if there is one.
    if (last?.role === "user") this.messages[this.messages.length - 1] = { ...last, content: [...last.content, block] };
    else this.messages.push({ role: "user", content: [block] });
    this.emit({ type: "steer", runId: this.runId, turn: this.turn, text, t: Date.now() });
  }

  // Session goal: a condition that must hold before a run may end. When the model stops,
  // an independent judge (fresh context, the check re-run, the diff) decides; "not met"
  // sends the model back to work with the judge's reasons. Persists across runs until met.
  goal: string | null = null;
  setGoal(goal: string | null) {
    this.goal = goal?.trim() || null;
    this.emit({ type: "goal", runId: this.runId, turn: this.turn, goal: this.goal, status: this.goal ? "set" : "cleared", t: Date.now() });
  }

  // The advisor model (Claude Code's /advisor): when set, the agent may call the advisor tool
  // itself. /verify and /goal use it as the judge; without one they use the session's model.
  advisorRef: string | null = null;
  setReviewer(r: Reviewer | undefined, ref: string | null = r ? r.model : null) {
    this.o.reviewer = r;
    this.advisorRef = r ? ref : null;
    this.o.toolContext.advise = r ? (q) => this.advise(q) : undefined;
  }

  private reviewer(): Reviewer {
    return this.o.reviewer ?? { provider: this.o.provider, model: this.o.model, contextWindow: this.o.contextWindow };
  }

  private reviewContext() {
    return { task: this.task, goal: this.goal, transcript: renderTranscript(this.messages), evidence: this.ledger.snapshot() };
  }

  async advise(question?: string): Promise<string> {
    const text = await advise(this.reviewer(), this.reviewContext(), question, this.o.signal);
    this.emit({ type: "review", runId: this.runId, turn: this.turn, kind: "advisor", text, t: Date.now() });
    return text;
  }

  // Independent verification of a criterion (default: the last task) against the workspace.
  // runCheck false judges from the diff alone (no test command run).
  async verify(criterion?: string, runCheck = true): Promise<Judgement> {
    const what = criterion ?? this.goal ?? this.task;
    if (!what.trim()) return { met: false, reason: "nothing to verify: no task has run in this session" };
    const j = await judge(this.reviewer(), this.reviewContext(), what, { toolContext: this.o.toolContext, testCommand: runCheck ? this.o.testCommand : null }, this.o.signal);
    this.emit({ type: "review", runId: this.runId, turn: this.turn, kind: "verify", text: j.reason, met: j.met, t: Date.now() });
    return j;
  }

  // Dream: consolidate this session into memory notes (dream.ts). Null when it cannot run
  // here: no memory, dreaming off, read-only mode (it writes), or no run since the last dream.
  get canDream(): boolean {
    return Boolean(this.o.memory && this.o.dreamNotes && this.o.mode !== "read-only" && this.runCount > this.dreamtAt);
  }
  private dreamtAt = 0; // runCount at the last dream: nothing new to consolidate until another run
  async dream(): Promise<DreamResult | null> {
    const m = this.o.memory;
    if (!m || !this.canDream) return null;
    const c = this.reviewContext();
    const runs = this.runCount;
    const d = await dream(this.reviewer(), m.store, { session: this.sessionId, scope: m.scopes[0]!, transcript: c.transcript, evidence: c.evidence, maxNotes: this.o.dreamNotes!, links: Boolean(m.links) }, this.o.signal);
    this.dreamtAt = runs; // only a dream that finished counts: a failed one can be tried again
    return d;
  }

  // What this session recalled, learned and changed, from the memory links.
  memoryMap(): string | null {
    const m = this.o.memory;
    return m?.links ? renderSessionMap(m.store.sessionMap(this.sessionId)) : null;
  }

  get mode(): PermissionMode {
    return this.o.mode;
  }

  private emit(e: AgentEvent) {
    this.o.onEvent?.(e);
  }

  // Runs one user request to completion. Can be called repeatedly for multi-turn chat.
  // checks false: a run that only writes something to review (a /flow plan) is not held to the
  // project's check by the evidence gate or self-verify; the project's tests say nothing about it.
  async run(prompt: string | ContentBlock[], opts: { checks?: boolean } = {}): Promise<RunSummary> {
    const start = performance.now();
    this.checks = opts.checks !== false;
    // Each call is its own run (own id and counters); the session keeps the history.
    if (this.runCount++ > 0) this.runId = newRunId();
    this.usage = emptyUsage();
    this.cost = null;
    this.toolCalls = 0;
    this.toolErrors = 0;
    this.firstTtft = null;
    this.changed = new Set();
    this.ledger = new EvidenceLedger(this.o.testCommand ?? null, this.o.failureMatchWindow);
    this.stuck = this.o.stuck ? new StuckDetector(this.o.stuck) : null;
    this.stuckReset = false;
    const content: ContentBlock[] = typeof prompt === "string" ? [{ type: "text", text: prompt }] : prompt;
    const promptText = textOf({ role: "user", content });
    this.task = this.goal ? `${promptText}\n\nSession goal (must hold before you finish): ${this.goal}` : promptText;
    this.emit({ type: "run_start", runId: this.runId, sessionId: this.sessionId, model: this.o.model, provider: this.o.provider.key, prompt: promptText, t: Date.now() });
    // Recalled memory rides on the user message, not the system prompt, so the cached
    // system prefix stays byte-stable (D4).
    if (this.o.toolContext.memory) this.o.toolContext.memory.runId = this.o.memory?.links ? this.runId : undefined;
    const recalled = this.recall(promptText);
    const attached = mentionedFiles(this.o.toolContext.root, promptText);
    for (const a of attached) this.o.toolContext.readFiles.add(a.abs);
    if (attached.length) this.emit({ type: "attachments", runId: this.runId, turn: this.turn, files: attached.map((a) => a.path), t: Date.now() });
    // Say plainly that these count as read, or models spend a turn re-reading them.
    const files: ContentBlock[] = attached.length ? [{ type: "text", text: `The user attached ${attached.map((a) => a.path).join(", ")} (current content below, with line numbers as read_file shows them). These files are already read in this session: edit them directly without calling read_file.\n\n${attached.map((a) => `<file path="${a.path}">\n${a.text}\n</file>`).join("\n\n")}` }] : [];
    const goal: ContentBlock[] = this.goal ? [{ type: "text", text: `[Session goal] ${this.goal}\nKeep working until this holds; an independent check decides when you stop.` }] : [];
    this.messages.push({ role: "user", content: [...(recalled.block ? [recalled.block] : []), ...content, ...files, ...goal] });
    const startTurn = this.turn;
    let outcome: RunOutcome = "completed";
    let error: string | undefined;
    let finalText = "";
    let maxTokens = this.o.maxTokens;
    let jsonRetries = 0;
    let jsonFeedback = 0;
    let truncationRetries = 0;
    let overflowRetried = false;
    let nudges = 0;
    let gated = 0;
    let cutoffs = 0;
    let verified = 0;
    let turnNoted = false;
    let wallNoted = false;
    // The wall-clock cap also cuts a model call, judge or tool in flight: checked only between turns, one long
    // generation or goal judgement overran it and the caller's hard kill left no run_end (D66).
    const callerSignal = this.o.signal;
    const deadline = this.o.wallTimeoutMs !== undefined ? AbortSignal.timeout(Math.max(1, this.o.wallTimeoutMs)) : null;
    if (deadline) this.setSignal(callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline);
    const wallHit = () => Boolean(deadline?.aborted) && !callerSignal?.aborted;

    try {
      while (true) {
        if (this.o.signal?.aborted) throw new Error("aborted");
        if (this.turn - startTurn >= this.o.maxTurns) {
          outcome = "max_turns";
          break;
        }
        // Wall-clock cap: its own outcome, so a time limit is never reported as a turn limit.
        const wall = this.o.wallTimeoutMs;
        const elapsed = performance.now() - start;
        if (wall !== undefined && elapsed >= wall) {
          this.emit({ type: "notice", runId: this.runId, turn: this.turn, text: `wall-clock limit of ${Math.round(wall / 1000)}s reached; run stopped`, t: Date.now() });
          outcome = "timeout";
          break;
        }
        // Wrap-up notes, once each, as the turn or time budget runs down (a recoveries feature).
        const frac = this.o.budgetNoteAt ?? 0;
        if (frac > 0) {
          const used = this.turn - startTurn;
          if (!turnNoted && Number.isFinite(this.o.maxTurns) && used >= frac * this.o.maxTurns) {
            turnNoted = true;
            this.appendNote(`[ah] ${this.o.maxTurns - used} model turns left: finish the change, run the check, and summarise.`);
          }
          if (!wallNoted && wall !== undefined && elapsed >= frac * wall) {
            wallNoted = true;
            this.appendNote(`[ah] ${Math.ceil((wall - elapsed) / 1000)} seconds left: finish the change, run the check, and summarise.`);
          }
        }
        if (this.o.budgetUsd !== undefined && (this.cost ?? 0) >= this.o.budgetUsd) {
          outcome = "budget";
          break;
        }
        // A streak of failed actions usually means the model is circling inside its own
        // transcript. Start a fresh episode from the task and the evidence instead.
        const streakLimit = this.o.resetAfterFailures ?? 0;
        const reset = (streakLimit > 0 && this.ledger.failureStreak >= streakLimit) || this.stuckReset;
        if (reset) {
          this.emit({ type: "retry", runId: this.runId, turn: this.turn, attempt: 1, reason: this.stuckReset ? "same call and result repeated; context rebuilt from task and evidence" : `${this.ledger.failureStreak} failed actions in a row with the same error; context rebuilt from task and evidence`, delayMs: 0, t: Date.now() });
          this.ledger.failureStreak = 0;
          this.stuckReset = false;
          this.stuck?.clear();
        }
        this.drainSteering();
        await this.maybeCompact(this.truncated || reset);
        this.truncated = false;
        this.turn++;
        this.emit({ type: "turn_start", runId: this.runId, turn: this.turn, contextTokens: estimateTokens(this.messages, this.o.system), t: Date.now() });

        let res;
        try {
          res = await this.callModel(maxTokens);
          jsonRetries = 0;
        } catch (err) {
          // The real context limit was hit: force summarisation and retry the turn once.
          if (err instanceof ProviderError && err.code === "context_overflow" && !overflowRetried) {
            overflowRetried = true;
            this.turn--;
            await this.maybeCompact(true);
            continue;
          }
          if (err instanceof ProviderError && err.code === "invalid_tool_json" && jsonRetries++ < 2) {
            this.emit({ type: "retry", runId: this.runId, turn: this.turn, attempt: jsonRetries, reason: "invalid tool JSON", delayMs: 0, t: Date.now() });
            this.turn--;
            continue;
          }
          // The same request keeps producing the same broken call: change the request instead
          // of ending the run (at most twice per run).
          if (err instanceof ProviderError && err.code === "invalid_tool_json" && jsonFeedback++ < 2 && this.o.recoveries !== false) {
            jsonRetries = 0;
            this.emit({ type: "retry", runId: this.runId, turn: this.turn, attempt: jsonFeedback, reason: "tool arguments kept failing to parse; told the model", delayMs: 0, t: Date.now() });
            const note: ContentBlock = { type: "text", text: `[ah] Your last tool call could not be used: ${err.message.replace(/^[^:]+: /, "")}. Nothing ran. Send the call again with valid JSON arguments (escape quotes and newlines inside strings), or split a large edit into smaller ones.` };
            const last = this.messages.at(-1);
            if (last?.role === "user") this.messages[this.messages.length - 1] = { ...last, content: [...last.content, note] };
            else this.messages.push({ role: "user", content: [note] });
            continue;
          }
          throw err;
        }
        const calls = toolCallsOf(res.message);
        if (res.stopReason === "refusal") {
          this.messages.push(res.message);
          finalText = textOf(res.message);
          outcome = "refusal";
          break;
        }
        // A tool input cut off at max_tokens can parse as a valid partial object: never run it.
        // Regenerating the same huge call with a bigger budget repeats minutes of decoding on
        // a local model and often truncates again, so record the cut-off and ask for the same
        // work in smaller pieces. (Without recoveries: retry once with a doubled budget.)
        if (res.stopReason === "max_tokens" && calls.length && this.o.recoveries !== false) {
          if (truncationRetries++ < 2) {
            const name = calls.at(-1)!.name;
            this.emit({ type: "retry", runId: this.runId, turn: this.turn, attempt: truncationRetries, reason: `${name} input cut off at the output limit; asked to split the work`, delayMs: 0, t: Date.now() });
            this.messages.push({ role: "assistant", content: [{ type: "text", text: textOf(res.message).trim() || `(reply cut off at the output limit while writing a ${name} call)` }] });
            this.messages.push({ role: "user", content: [{ type: "text", text: `[ah] Your last reply hit the output limit (${maxTokens} tokens) while writing a ${name} call. The call was cut off and discarded: nothing ran and no file changed. Do the same work in smaller steps: split large content across several files or successive calls, each well under the limit, and keep reasoning short.` }] });
            continue;
          }
          outcome = "max_tokens";
          break;
        }
        if (res.stopReason === "max_tokens" && calls.length) {
          if (truncationRetries++ < 1 && maxTokens < (this.o.maxOutputTokens ?? Number.POSITIVE_INFINITY)) {
            maxTokens = Math.min(maxTokens * 2, this.o.maxOutputTokens ?? maxTokens * 2);
            this.emit({ type: "retry", runId: this.runId, turn: this.turn, attempt: truncationRetries, reason: "tool input truncated at max_tokens", delayMs: 0, t: Date.now() });
            this.turn--;
            continue;
          }
          outcome = "max_tokens";
          break;
        }
        this.messages.push(res.message);
        // A turn with neither an answer nor a tool call (e.g. a reasoning model that spent
        // the turn thinking) is not a finished task: nudge the model to continue.
        if (!calls.length && !textOf(res.message).trim() && res.stopReason !== "max_tokens" && nudges < 2 && this.o.recoveries !== false) {
          nudges++;
          this.emit({ type: "retry", runId: this.runId, turn: this.turn, attempt: nudges, reason: "turn ended without an answer or tool call", delayMs: 0, t: Date.now() });
          this.messages.push({ role: "user", content: [{ type: "text", text: "You ended your turn without a tool call or a reply. Continue the task: use the tools to make the change and verify it, then reply with a short summary." }] });
          continue;
        }
        // Evidence gate: the model wants to finish, but files changed and no check has
        // passed since. Ask once; the verdict records what happened either way.
        // A failing check is re-asked up to gateRetries times (the model has usually stopped on a
        // wrong belief that it is done); "no check has run" is asked once, since "none applies" is legitimate.
        const owed = !calls.length && res.stopReason !== "max_tokens" && this.o.evidenceGate !== false && this.checks ? this.ledger.unverified() : null;
        const debt = owed && (owed.lastFailed ? gated < 1 + (this.o.gateRetries ?? 0) : gated < 1) ? owed : null;
        if (debt) {
          gated++;
          this.emit({ type: "evidence_gate", runId: this.runId, turn: this.turn, files: debt.files, lastFailed: debt.lastFailed, t: Date.now() });
          const how = this.o.testCommand ? `\`${this.o.testCommand}\` (run_tests) or the build/type check` : "the project's tests, build or type check";
          const text = debt.lastFailed
            ? `[ah] You are not done: the last check (\`${debt.check}\`) FAILED and ${debt.files.join(", ")} changed without a passing check since.${debt.error ? `\n\nWhat failed:\n${debt.error}\n` : " "}\nFix the failure and re-run ${how}. Only if it truly cannot pass, say exactly why in your final reply.`
            : `[ah] You changed ${debt.files.join(", ")} but no check has passed since. Run ${how} now and fix any failure. If no check applies, say so explicitly in your final reply.`;
          this.messages.push({ role: "user", content: [{ type: "text", text }] });
          continue;
        }
        // A reply cut off at the output cap with no tool call (typically a reasoning model
        // that thought until the limit) is not an answer: ask for a short next step.
        if (!calls.length && res.stopReason === "max_tokens" && cutoffs < 2 && this.o.recoveries !== false) {
          cutoffs++;
          this.emit({ type: "retry", runId: this.runId, turn: this.turn, attempt: cutoffs, reason: "reply hit the output limit without a tool call", delayMs: 0, t: Date.now() });
          this.messages.push({ role: "user", content: [{ type: "text", text: "[ah] Your reply was cut off at the output limit. Think less per turn: take the next concrete step with a tool now (write or run code), then continue." }] });
          continue;
        }
        // Self-verify: the model wants to finish a run that changed files. An independent check
        // (fresh context, the diff, and in auto mode the tests re-run) decides, at most
        // selfVerifyRounds times. After the last one the model gets the reasons once more and
        // the run ends at its next stop. A session goal has its own gate, below.
        const rounds = this.o.selfVerifyRounds ?? 0;
        if (!calls.length && !this.goal && res.stopReason !== "max_tokens" && this.changed.size && verified < rounds && this.checks) {
          verified++;
          // A reviewer that fails or gives no verdict is no judgement: the run ends as it would have without the check.
          const j = await this.verify(this.task, this.o.mode === "auto").catch((err: Error): Judgement => {
            if (this.o.signal?.aborted) throw err;
            return { met: false, noVerdict: true, reason: `the check itself failed: ${err.message}` };
          });
          if (j.noVerdict) this.emit({ type: "notice", runId: this.runId, turn: this.turn, text: `self-verify: no verdict (${j.reason.slice(0, 200)}); finishing without it`, t: Date.now() });
          else if (!j.met && !j.blocked) {
            const last = verified >= rounds;
            if (last) this.emit({ type: "notice", runId: this.runId, turn: this.turn, text: `self-verify: still not met after ${verified} independent checks: ${j.reason}`, t: Date.now() });
            this.messages.push({ role: "user", content: [{ type: "text", text: `[ah] An independent check says the task is not done: ${j.reason}\n\nFix that and re-run the check.${last ? " This was the last independent check: say in your final reply what still does not hold." : ""}` }] });
            continue;
          }
        }

        // Goal gate: the model wants to stop; an independent judge decides whether the goal holds.
        if (!calls.length && this.goal && res.stopReason !== "max_tokens") {
          const j = await this.verify(this.goal);
          this.emit({ type: "goal", runId: this.runId, turn: this.turn, goal: this.goal, status: j.met ? "met" : j.blocked ? "blocked" : "not_met", reason: j.reason, t: Date.now() });
          // Blocked on the user: end the run with the goal kept, instead of spending turns.
          if (!j.met && !j.blocked) {
            this.messages.push({ role: "user", content: [{ type: "text", text: `[ah] Goal not met yet, per an independent check: ${j.reason}\n\nKeep working toward the goal: ${this.goal}` }] });
            continue;
          }
          if (j.met) this.goal = null;
        }
        if (!calls.length) {
          finalText = textOf(res.message);
          if (res.stopReason === "max_tokens") outcome = "max_tokens";
          break;
        }
        const results = await this.runTools(calls);
        this.messages.push({ role: "user", content: results });
      }
    } catch (err) {
      const msg = (err as Error).message ?? String(err);
      if (wallHit()) {
        outcome = "timeout";
        this.emit({ type: "notice", runId: this.runId, turn: this.turn, text: `wall-clock limit of ${Math.round(this.o.wallTimeoutMs! / 1000)}s reached mid-turn; run stopped`, t: Date.now() });
      } else {
        outcome = this.o.signal?.aborted || msg === "aborted" ? "aborted" : "error";
        error = msg;
        this.emit({ type: "error", runId: this.runId, turn: this.turn, message: msg, t: Date.now() });
      }
    } finally {
      if (deadline) this.setSignal(callerSignal);
    }

    const verdict = this.ledger.verdict(outcome === "completed");
    this.settleMemory(verdict, recalled.ids);
    const summary: RunSummary = {
      verdict,
      runId: this.runId,
      outcome,
      finalText,
      turns: this.turn - startTurn,
      toolCalls: this.toolCalls,
      toolErrors: this.toolErrors,
      usage: this.usage,
      costUsd: this.cost,
      wallMs: performance.now() - start,
      ttftMs: this.firstTtft,
      changedFiles: [...this.changed].sort(),
      ...(error ? { error } : {}),
    };
    this.emit({ type: "run_end", runId: this.runId, result: summary, t: Date.now() });
    return summary;
  }

  // One model call with retry/backoff on transient provider errors.
  private async callModel(maxTokens: number) {
    const maxRetries = this.o.maxRetries ?? 3;
    for (let attempt = 1; ; attempt++) {
      this.emit({ type: "model_request", runId: this.runId, turn: this.turn, attempt, t: Date.now() });
      const t0 = performance.now();
      let ttft: number | null = null;
      // Per-request abort so a looping generation can be cut without ending the run.
      const req = new AbortController();
      const onAbort = () => req.abort();
      this.o.signal?.addEventListener("abort", onAbort);
      const guard = this.o.recoveries === false ? null : new RepetitionGuard();
      let looped = false;
      try {
        const specs = this.o.tools.specs(this.o.mode, this.o.toolContext, this.o.compactTools);
        const textMode = this.o.toolProtocol === "text" || this.textProtocolFallback;
        const stream = this.o.provider.stream({
          model: this.o.model,
          system: textMode ? `${this.o.system}\n\n${textProtocolInstructions(specs)}` : this.o.system,
          messages: textMode ? toTextProtocol(this.messages) : this.messages,
          tools: textMode ? [] : specs,
          maxTokens,
          reasoning: this.o.reasoning,
          temperature: this.o.temperature,
          ...this.o.sampling,
          templateKwargs: this.o.templateKwargs,
          params: this.o.params,
          contextWindow: this.o.contextWindow,
          signal: req.signal,
        });
        let done: Extract<StreamEvent, { type: "done" }> | undefined;
        // Where the output goes (reasoning, reply, tool arguments), and live progress while a
        // long tool call is being written (a big write_file can stream for minutes).
        const out = { thinking: 0, text: 0, toolArgs: 0 };
        let writing: { id: string; name: string; chars: number; at: number } | null = null;
        for await (const ev of stream) {
          if (ev.type === "thinking_delta") out.thinking += ev.text.length;
          else if (ev.type === "text_delta") out.text += ev.text.length;
          else if (ev.type === "tool_call_start") writing = { id: ev.id, name: ev.name, chars: 0, at: Number.NEGATIVE_INFINITY };
          else if (ev.type === "tool_call_delta") {
            out.toolArgs += ev.partialJson.length;
            if (writing) {
              writing.chars += ev.partialJson.length;
              const now = performance.now();
              if (now - writing.at > 500) {
                writing.at = now;
                this.emit({ type: "tool_call_progress", runId: this.runId, turn: this.turn, name: writing.name, chars: writing.chars, t: Date.now() });
              }
            }
          }
          if (ttft === null && (ev.type === "text_delta" || ev.type === "tool_call_start" || ev.type === "thinking_delta")) {
            ttft = performance.now() - t0;
            this.firstTtft ??= ttft;
            this.emit({ type: "first_token", runId: this.runId, turn: this.turn, ttftMs: ttft, t: Date.now() });
          }
          if (ev.type === "text_delta") this.emit({ type: "text_delta", runId: this.runId, turn: this.turn, text: ev.text });
          else if (ev.type === "thinking_delta") this.emit({ type: "thinking_delta", runId: this.runId, turn: this.turn, text: ev.text });
          if ((ev.type === "text_delta" || ev.type === "thinking_delta" || ev.type === "tool_call_delta") && guard?.push(ev.type === "tool_call_delta" ? ev.partialJson : ev.text)) {
            looped = true;
            req.abort();
            break;
          }
          else if (ev.type === "done") done = ev;
        }
        if (looped) throw new LoopDetected();
        if (!done) throw new Error("provider stream ended without a done event");
        // The server said it produced tool calls but delivered none (its tool-call parser
        // failed on this model's format). Switch this session to the text protocol, where
        // ah parses calls itself, and retry the turn.
        if (this.o.recoveries !== false && !textMode && done.stopReason === "tool_use" && !toolCallsOf(done.message).length && !textOf(done.message).trim()) {
          this.textProtocolFallback = true;
          this.emit({ type: "retry", runId: this.runId, turn: this.turn, attempt, reason: "server reported tool calls but sent none; switching to text tool protocol", delayMs: 0, t: Date.now() });
          continue;
        }
        // A response with no content and no tokens is a server failure, not an answer.
        if (!done.message.content.length && !done.usage.outputTokens && done.stopReason !== "refusal")
          throw new ProviderError(`${this.o.provider.key}: empty response from the model server`, this.o.provider.key, 502, true);
        if (textMode || this.o.parseTextToolCalls !== false) {
          const recovered = recoverToolCalls(done.message, specs.map((s) => s.name), `txt_${this.runId.slice(-6)}_${this.turn}_${attempt}`);
          if (recovered) {
            done = { ...done, message: recovered.message, stopReason: done.stopReason === "max_tokens" ? "max_tokens" : "tool_use" };
            this.emit({ type: "tool_calls_recovered", runId: this.runId, turn: this.turn, count: toolCallsOf(recovered.message).length, formats: recovered.formats, t: Date.now() });
          }
        }
        const latencyMs = performance.now() - t0;
        const cost = costOf(done.usage, this.o.pricing);
        this.usage = addUsage(this.usage, done.usage);
        this.cost = addCost(this.cost, cost);
        const genMs = ttft === null ? latencyMs : latencyMs - ttft;
        this.emit({
          type: "model_response",
          runId: this.runId,
          turn: this.turn,
          stopReason: done.stopReason,
          usage: done.usage,
          costUsd: cost,
          latencyMs,
          ttftMs: ttft,
          // Rates over very short windows are burst artefacts (e.g. a tool call sent in one chunk).
          outputTokensPerSec: genMs >= 250 && done.usage.outputTokens ? (done.usage.outputTokens / genMs) * 1000 : null,
          toolCalls: toolCallsOf(done.message).length,
          timings: done.timings,
          outputChars: out,
          t: Date.now(),
        });
        this.checkTruncation(done.usage.inputTokens);
        return { message: done.message, stopReason: done.stopReason };
      } catch (err) {
        if (this.o.signal?.aborted) throw new Error("aborted");
        if (err instanceof LoopDetected || looped) {
          // Tell the model what happened and let it try the turn again (at most twice).
          if (this.loopRecoveries++ >= 2) throw new Error("model output kept looping");
          this.emit({ type: "retry", runId: this.runId, turn: this.turn, attempt, reason: "repetitive output detected; request cut and retried", delayMs: 0, t: Date.now() });
          const note = { type: "text" as const, text: "[ah] Your previous reply started repeating itself and was cut off. Do not repeat; take the next concrete step with a tool, or give the final answer." };
          const last = this.messages.at(-1);
          // Attach to the pending user turn to keep roles alternating.
          if (last?.role === "user") this.messages[this.messages.length - 1] = { ...last, content: [...last.content, note] };
          else this.messages.push({ role: "user", content: [note] });
          continue;
        }
        // The server could not parse the model's tool calls: ah parses them itself from here on.
        if (err instanceof ProviderError && err.code === "tool_parse" && this.o.recoveries !== false && !this.textProtocolFallback && this.o.toolProtocol !== "text") {
          this.textProtocolFallback = true;
          this.emit({ type: "retry", runId: this.runId, turn: this.turn, attempt, reason: "server could not parse the model's tool calls; switching to text tool protocol", delayMs: 0, t: Date.now() });
          continue;
        }
        const retryable = err instanceof ProviderError && err.retryable && err.code !== "invalid_tool_json";
        if (!retryable || attempt > maxRetries) throw err;
        // An unreachable server is usually restarting or reloading a model: wait longer.
        const base = err instanceof ProviderError && err.code === "unavailable" ? 3000 : 500;
        const delayMs = Math.min(30_000, base * 2 ** (attempt - 1)) + Math.floor(Math.random() * 250);
        this.emit({ type: "retry", runId: this.runId, turn: this.turn, attempt, reason: (err as Error).message.slice(0, 200), delayMs, t: Date.now() });
        await sleep(delayMs, this.o.signal);
      } finally {
        this.o.signal?.removeEventListener("abort", onAbort);
      }
    }
  }

  // Local runtimes can drop the start of an over-long prompt without an error. When the
  // runtime saw far fewer tokens than we sent and sat at the window edge, flag it and
  // compact before the next turn.
  private truncated = false;
  private checkTruncation(reported: number) {
    const window = this.o.contextWindow;
    if (!window || !reported) return;
    const estimate = estimateTokens(this.messages, this.o.system);
    if (reported >= window * 0.9 && estimate > reported * 1.3) {
      this.truncated = true;
      this.emit({ type: "context_truncated", runId: this.runId, turn: this.turn, reportedTokens: reported, estimatedTokens: estimate, window, t: Date.now() });
    }
  }

  private async runOneTool(c: ToolCallBlock): Promise<ContentBlock[]> {
    const tool = this.o.tools.get(c.name);
    const summary = tool?.summarize?.(c.input) ?? c.name;
    this.emit({ type: "tool_start", runId: this.runId, turn: this.turn, id: c.id, name: c.name, input: c.input, summary, t: Date.now() });
    const out = await this.o.tools.execute(c.name, c.input, this.o.toolContext, this.o.mode, this.o.approve);
    this.toolCalls++;
    if (out.isError) this.toolErrors++;
    out.changedFiles?.forEach((f) => this.changed.add(f));
    this.ledger.observe({ name: c.name, input: c.input, summary, isError: Boolean(out.isError), denied: Boolean(out.denied), content: out.content, changedFiles: out.changedFiles ?? [], turn: this.turn });
    const obs = { name: c.name, input: c.input, isError: Boolean(out.isError), content: out.content };
    let note = this.ledger.ownTestNote(obs) + this.ledger.runnerNote(obs);
    const stuck = out.denied ? null : this.stuck?.record(c.name, c.input, out.content);
    if (stuck) {
      note += stuckNote(stuck);
      if (stuck.reset) this.stuckReset = true;
      this.emit({ type: "stuck", runId: this.runId, turn: this.turn, name: c.name, kind: stuck.kind, count: stuck.count, reset: stuck.reset, t: Date.now() });
    }
    this.emit({
      type: "tool_end",
      runId: this.runId,
      turn: this.turn,
      id: c.id,
      name: c.name,
      durationMs: out.durationMs,
      isError: Boolean(out.isError),
      denied: Boolean(out.denied),
      outputChars: out.content.length,
      changedFiles: out.changedFiles ?? [],
      preview: (out.content + note).slice(0, 4000), // what the model was told, harness notes included
      t: Date.now(),
    });
    const shot = out.images?.at(-1);
    if (shot) this.emit({ type: "tool_image", runId: this.runId, turn: this.turn, id: c.id, name: c.name, mediaType: shot.mediaType, data: shot.data });
    const blocks: ContentBlock[] = [{ type: "tool_result", toolCallId: c.id, content: note ? `${out.content}${note}` : out.content, isError: out.isError }];
    // Images (read_file on a png, generate_image) go back to the model as content.
    for (const img of out.images ?? []) blocks.push(img);
    return blocks;
  }

  // One turn may carry several calls. Consecutive read-only calls run concurrently; a write
  // (edit, bash, run_tests) runs alone, in call order, so the evidence ledger sees edits and
  // checks in the order the model issued them.
  private async runTools(calls: ToolCallBlock[]): Promise<ContentBlock[]> {
    const readOnly = (c: ToolCallBlock) => this.o.parallelTools !== false && Boolean(this.o.tools.get(c.name)?.readOnly);
    const results: ContentBlock[][] = [];
    for (let i = 0; i < calls.length; ) {
      let end = i + 1;
      if (readOnly(calls[i]!)) while (end < calls.length && readOnly(calls[end]!)) end++;
      results.push(...(await Promise.all(calls.slice(i, end).map((c) => this.runOneTool(c)))));
      i = end;
    }
    // Tool results first (provider requirement), then any images.
    const flat = results.flat();
    return [...flat.filter((b) => b.type === "tool_result"), ...flat.filter((b) => b.type !== "tool_result")];
  }

  private ledger = new EvidenceLedger();
  private stuck: StuckDetector | null = null;
  private stuckReset = false; // set by a long repeat; the loop rebuilds the context at its next turn

  // A harness note rides on the pending user turn to keep roles alternating.
  private appendNote(text: string) {
    const note: ContentBlock = { type: "text", text };
    const last = this.messages.at(-1);
    if (last?.role === "user") this.messages[this.messages.length - 1] = { ...last, content: [...last.content, note] };
    else this.messages.push({ role: "user", content: [note] });
  }
  private task = "";

  private recall(prompt: string): { block: ContentBlock | null; ids: number[] } {
    const m = this.o.memory;
    if (!m) return { block: null, ids: [] };
    const hits = m.store.search(prompt, m.scopes, m.recallLimit ?? 5);
    if (!hits.length) return { block: null, ids: [] };
    if (m.links) for (const h of hits) m.store.link(this.runId, "recalled", memNode(h.id));
    this.emit({ type: "memory_recall", runId: this.runId, turn: this.turn, memories: hits.map((h) => ({ id: h.id, kind: h.kind, trust: h.trust, text: h.text.slice(0, 300) })), t: Date.now() });
    const lines = hits.map((h) => `- [${h.kind}, trust ${h.trust.toFixed(2)}] ${h.text}`);
    return {
      ids: hits.map((h) => h.id),
      block: { type: "text", text: `<memory>\nFrom earlier sessions (lessons are harness-verified; notes are unverified claims; check before relying on them):\n${lines.join("\n")}\n</memory>` },
    };
  }

  private settleMemory(verdict: ReturnType<EvidenceLedger["verdict"]>, recalled: number[]) {
    const lessons = this.ledger.lessons(verdict);
    const m = this.o.memory;
    if (m) {
      try {
        const learned = lessons.map((l) => m.store.save({ scope: m.scopes[0]!, kind: "lesson", text: l.text, sourceRun: this.runId }));
        if (m.links) {
          m.store.link(this.sessionId, "ran", this.runId);
          m.store.link(this.runId, "verdict", verdict);
          for (const id of learned) m.store.link(this.runId, "learned", memNode(id));
          for (const f of this.changed) m.store.link(this.runId, "changed", fileNode(f));
        }
        if (recalled.length) m.store.reinforce(recalled, verdict === "verified" ? "verified" : verdict === "failed" ? "failed" : "unverified");
      } catch {
        /* memory is best-effort */
      }
    }
    this.emit({ type: "evidence", runId: this.runId, verdict, surprises: this.ledger.surprises, checksPassed: this.ledger.checksPassed, checksFailed: this.ledger.checksFailed, lessons: lessons.map((l) => l.text), t: Date.now() });
  }

  // Keeps the context under budget: first elide old tool output, then summarise.
  private async maybeCompact(force: boolean) {
    const window = this.o.contextWindow;
    if (!window && !force) return;
    const budget = (window ?? 0) * (this.o.contextBudgetRatio ?? 0.8);
    const before = estimateTokens(this.messages, this.o.system);
    if (!force && before <= budget) return;
    const elided = elideOldToolResults(this.messages);
    const afterElide = estimateTokens(elided, this.o.system);
    if (!force && afterElide <= budget * 0.9) {
      this.messages = stripThinking(elided);
      this.o.toolContext.readCache?.clear();
      this.emit({ type: "compaction", runId: this.runId, turn: this.turn, beforeTokens: before, afterTokens: afterElide, strategy: "elide", t: Date.now() });
      return;
    }
    const keep = force ? 2 : 6;
    let cut = safeCutIndex(this.messages, keep);
    // One long task has a single plain user message (its prompt), so there is no user
    // boundary to cut at: cut before an assistant turn instead (tool pairs stay intact).
    if (cut <= 0) for (let i = this.messages.length - keep; i >= 2 && cut <= 0; i--) if (this.messages[i]?.role === "assistant") cut = i;
    if (cut <= 0) return;
    const head = this.messages.slice(0, cut);
    const tail = this.messages.slice(cut);
    const res = await this.o.provider.stream({
      model: this.o.model,
      system: "You compress coding-agent transcripts into faithful working notes.",
      messages: [{ role: "user", content: [{ type: "text", text: `${COMPACTION_PROMPT}\n\n<transcript>\n${renderTranscript(head)}\n</transcript>` }] }],
      tools: [],
      maxTokens: 4096,
      signal: this.o.signal,
    });
    let summary = "";
    for await (const ev of res) {
      if (ev.type === "done") {
        summary = textOf(ev.message);
        this.usage = addUsage(this.usage, ev.usage);
        this.cost = addCost(this.cost, costOf(ev.usage, this.o.pricing));
      }
    }
    this.o.toolContext.readCache?.clear();
    this.messages = stripThinking([
      // The task verbatim, harness-observed facts, then the model's own summary (D30).
      { role: "user", content: [{ type: "text", text: `[Earlier conversation compacted]\n<task>\n${this.task}\n</task>\n\n<evidence source="harness">\n${this.ledger.snapshot()}\n</evidence>\n\n<notes source="model">\n${summary}\n</notes>` }] },
      ...(tail[0]?.role === "assistant" ? [] : [{ role: "assistant" as const, content: [{ type: "text" as const, text: "Understood. Continuing from these notes." }] }]),
      ...tail,
    ]);
    // A compaction summary is a faithful record of the session so far: keep it as an episode.
    if (summary.trim() && this.o.memory) {
      try {
        this.o.memory.store.save({ scope: this.o.memory.scopes[0]!, kind: "episode", text: summary, sourceRun: this.runId });
      } catch {
        /* memory is best-effort; never fail a run on it */
      }
    }
    const after = estimateTokens(this.messages, this.o.system);
    this.emit({ type: "compaction", runId: this.runId, turn: this.turn, beforeTokens: before, afterTokens: after, strategy: "summarize", t: Date.now() });
  }
}
