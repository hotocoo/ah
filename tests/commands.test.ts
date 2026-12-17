import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMMAND_HELP, COMMANDS, runCommand, suggestNext } from "../src/agent/commands.ts";
import type { RunSummary } from "../src/agent/events.ts";
import type { AgentEvent } from "../src/agent/events.ts";
import { parseFlow, reconcile } from "../src/agent/flow.ts";
import { Agent } from "../src/agent/loop.ts";
import { emptyUsage, textOf, type StreamEvent } from "../src/core/types.ts";
import { MockProvider, type MockTurn } from "../src/providers/mock.ts";
import { ProviderError, sseData, type Provider } from "../src/providers/provider.ts";
import { ALL_TOOLS, ToolRegistry } from "../src/tools/index.ts";

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

// A reviewer that answers from a queue and records what it was shown.
function reviewer(replies: string[]) {
  const prompts: string[] = [];
  const provider = {
    key: "judge",
    kind: "mock",
    capabilities: new MockProvider().capabilities,
    listModels: async () => [],
    async *stream(req: { messages: { role: "user"; content: { type: "text"; text: string }[] }[] }): AsyncGenerator<StreamEvent> {
      prompts.push(textOf(req.messages[0]!));
      const text = replies.shift() ?? "MET";
      yield { type: "done", message: { role: "assistant", content: [{ type: "text", text }] }, stopReason: "end_turn", usage: emptyUsage() };
    },
  } as unknown as Provider;
  return { reviewer: { provider, model: "judge" }, prompts };
}

function setup(script: MockTurn[], replies: string[], testCommand: string | null = null) {
  const root = mkdtempSync(join(tmpdir(), "ah-cmd-"));
  roots.push(root);
  writeFileSync(join(root, "math.ts"), "export function add(a: number, b: number) {\n  return a + b;\n}\nexport const twice = (x: number) => add(x, x);\n");
  const events: AgentEvent[] = [];
  const r = reviewer(replies);
  const agent = new Agent({
    provider: new MockProvider({ script }),
    model: "scripted",
    system: "sys",
    tools: new ToolRegistry(ALL_TOOLS),
    toolContext: { root, bashTimeoutMs: 10_000, todos: [], readFiles: new Set(), media: {} },
    mode: "auto",
    maxTurns: 10,
    maxTokens: 1000,
    onEvent: (e) => events.push(e),
    evidenceGate: false,
    testCommand,
    reviewer: r.reviewer,
  });
  const printed: string[] = [];
  const host = { agent, root, run: (p: string, o?: { checks?: boolean }) => agent.run(p, o), print: (t: string) => void printed.push(t) };
  return { root, agent, events, printed, host, prompts: r.prompts };
}

describe("session commands", () => {
  test("/goal keeps the agent working until the independent judge says MET, then clears", async () => {
    const s = setup(
      [
        { toolCalls: [{ name: "write_file", input: { path: "a.txt", content: "a" } }] },
        { text: "Done, the goal is complete." },
        { toolCalls: [{ name: "write_file", input: { path: "b.txt", content: "b" } }] },
        { text: "Now both files exist." },
      ],
      ["NOT MET\nb.txt is missing", "MET"],
    );
    expect(await runCommand("/goal a.txt and b.txt exist", s.host)).toBe(true);
    expect(existsSync(join(s.root, "b.txt"))).toBe(true);
    const goals = s.events.filter((e) => e.type === "goal").map((e) => (e as { status: string }).status);
    expect(goals).toEqual(["set", "not_met", "met"]);
    expect(s.agent.goal).toBeNull();
    // The judge's reasons reached the model; the judge saw the goal, not the model's claim as fact.
    expect(JSON.stringify(s.agent.messages)).toContain("b.txt is missing");
    expect(s.prompts[0]).toContain("<goal>\na.txt and b.txt exist\n</goal>");
  });

  test("a BLOCKED verdict ends the run and keeps the goal", async () => {
    const s = setup([{ text: "I need the API key to continue." }], ["BLOCKED\nneeds the user's API key"]);
    await runCommand("/goal the deploy script runs", s.host);
    expect(s.events.filter((e) => e.type === "run_end")).toHaveLength(1);
    expect(s.events.some((e) => e.type === "goal" && e.status === "blocked")).toBe(true);
    expect(s.agent.goal).toBe("the deploy script runs");
  });

  test("a failing check overrides a MET verdict", async () => {
    const s = setup([{ text: "All done." }], ["MET"], "exit 3");
    await s.agent.run("do nothing");
    expect(await runCommand("/verify", s.host)).toBe(true);
    expect(s.printed.at(-1)).toStartWith("NOT MET (`exit 3` fails)");
  });

  test("/advisor sets a model the agent then consults through the advisor tool", async () => {
    const s = setup(
      [{ toolCalls: [{ name: "advisor", input: { question: "is the sign wrong?" } }] }, { text: "Fixed the sign." }],
      ["Check the sign in add before anything else."],
    );
    const r = (s.agent as unknown as { o: { reviewer: unknown } }).o.reviewer; // the queue-backed judge
    s.agent.setReviewer(undefined);
    await runCommand("/advisor", s.host);
    expect(s.printed.at(-1)).toContain("no advisor");
    await runCommand("/advisor big/model", { ...s.host, resolveModel: async () => r as never });
    expect(s.agent.advisorRef).toBe("big/model");
    await s.agent.run("look at math.ts");
    expect(s.prompts[0]).toContain("The agent asks: is the sign wrong?");
    expect(JSON.stringify(s.agent.messages)).toContain("Check the sign in add");
    await runCommand("/advisor off", s.host);
    expect(s.agent.advisorRef).toBeNull();
  });

  test("/loop runs back to back until the check passes", async () => {
    const s = setup([{ text: "one" }, { text: "two" }, { text: "three" }], ["NOT MET\nnot yet", "MET"]);
    await runCommand("/loop 5x tidy up", s.host);
    expect(s.events.filter((e) => e.type === "run_end")).toHaveLength(2);
    expect(s.printed.some((p) => p.startsWith("loop 2: MET"))).toBe(true);
  });

  test("/loop hands the judge's defects to the next run, stops on BLOCKED, says when runs ran out", async () => {
    const s = setup([{ text: "one" }, { text: "two" }, { text: "three" }], ["NOT MET\npaginate skips the last page", "BLOCKED\nneeds an API key"]);
    await runCommand("/loop 5x fix paging", s.host);
    expect(s.events.filter((e) => e.type === "run_end")).toHaveLength(2);
    const second = JSON.stringify(s.agent.messages);
    expect(second).toContain("paginate skips the last page");
    expect(second).toContain("saw no file edits");
    expect(s.printed).toContain("loop stopped: blocked, needs you");

    const x = setup([{ text: "one" }, { text: "two" }], ["NOT MET\nno", "NOT MET\nstill no"]);
    await runCommand("/loop 2x fix paging", x.host);
    expect(x.printed.at(-1)).toBe("loop stopped: exhausted, not met after 2 runs");
  });

  test("/loop: a run that edited files is not told it changed nothing; no verdict reruns the bare task", async () => {
    const s = setup([{ toolCalls: [{ name: "write_file", input: { path: "a.txt", content: "a" } }] }, { text: "wrote" }, { text: "again" }], ["NOT MET\nb.txt missing", "MET"]);
    await runCommand("/loop 3x add files", s.host);
    const text = JSON.stringify(s.agent.messages);
    expect(text).toContain("b.txt missing");
    expect(text).not.toContain("saw no file edits");

    const n = setup([{ text: "one" }, { text: "two" }], ["", "", "MET"]); // empty, empty again on the re-ask: no verdict
    await runCommand("/loop 2x tidy", n.host);
    expect(n.events.filter((e) => e.type === "run_end")).toHaveLength(2);
    expect(JSON.stringify(n.agent.messages)).not.toContain("Not done yet");
  });

  test("/flow rejects malformed graphs: cycle, unknown need, duplicate id, missing contract", () => {
    const f = (steps: unknown) => () => parseFlow(JSON.stringify({ steps }));
    expect(f([{ id: "a", task: "t", done: "d", needs: ["b"] }, { id: "b", task: "t", done: "d", needs: ["a"] }])).toThrow("cycle");
    expect(f([{ id: "a", task: "t", done: "d", needs: ["x"] }])).toThrow("not a step");
    expect(f([{ id: "a", task: "t", done: "d" }, { id: "a", task: "t", done: "d" }])).toThrow("twice");
    expect(f([{ id: "a", task: "t" }])).toThrow('"done"');
    expect(parseFlow(JSON.stringify({ steps: [{ id: "b", task: "t", done: "d", needs: ["a"] }, { id: "a", task: "t", done: "d" }] })).map((s) => s.id)).toEqual(["a", "b"]);
  });

  test("/flow invalidates only a changed or redone step and what depends on it", () => {
    const steps = parseFlow(JSON.stringify({ steps: [{ id: "a", task: "t", done: "d" }, { id: "b", task: "t", done: "d", needs: ["a"] }, { id: "c", task: "t", done: "d" }] }));
    const all = Object.fromEntries(Object.entries(reconcile(steps, {})).map(([k, v]) => [k, { ...v, status: "accepted" as const }]));
    expect(Object.values(reconcile(steps, all)).map((v) => v.status)).toEqual(["accepted", "accepted", "accepted"]);
    const changed = steps.map((s) => (s.id === "a" ? { ...s, task: "new" } : s));
    expect(reconcile(changed, all)).toMatchObject({ a: { status: "pending" }, b: { status: "pending" }, c: { status: "accepted" } });
    expect(reconcile(steps, all, "b")).toMatchObject({ a: { status: "accepted" }, b: { status: "pending" }, c: { status: "accepted" } });
  });

  test("/flow runs steps in order with upstream contracts, waits on a blocked step, resumes from saved state", async () => {
    const s = setup([{ text: "a" }, { text: "b" }, { text: "c" }, { text: "b again" }], ["MET", "BLOCKED\nneeds a key", "MET", "MET"]);
    writeFileSync(join(s.root, "steps.json"), JSON.stringify({ steps: [{ id: "c", task: "write docs", done: "docs exist", needs: ["b"] }, { id: "a", task: "add schema", done: "schema.sql exists" }, { id: "b", task: "add api", done: "api works", needs: ["a"] }, { id: "d", task: "add ci", done: "ci exists" }] }));
    await runCommand("/flow steps.json", s.host);
    expect(s.printed).toContain("step c: waits on b");
    expect(s.printed.at(-1)).toBe("flow steps.json:\n  a: accepted\n  b: blocked\n  c: pending\n  d: accepted");
    expect(JSON.stringify(s.agent.messages)).toContain("a: schema.sql exists");
    expect(JSON.parse(readFileSync(join(s.root, ".ah/flow-state/steps.json.json"), "utf8")).b.status).toBe("blocked");
    s.printed.length = 0;
    await runCommand("/flow steps.json", s.host); // a and d are kept; b runs again, then c
    expect(s.events.filter((e) => e.type === "run_end")).toHaveLength(5);
    expect(s.printed.at(-1)).toBe("flow steps.json:\n  a: accepted\n  b: accepted\n  c: accepted\n  d: accepted");
    await runCommand("/flow ../x.json", s.host);
    expect(s.printed.at(-1)).toContain("flow ../x.json:");
  });

  test("/flow: a gated step waits for /flow ... approve; a changed step must be approved again", async () => {
    const s = setup([{ text: "migrated" }], ["MET"]);
    writeFileSync(join(s.root, "f.json"), JSON.stringify({ steps: [{ id: "drop", task: "drop the old table", done: "old table gone", approve: true }] }));
    await runCommand("/flow f.json", s.host);
    expect(s.printed).toContain("step drop: needs your approval first. Read it in f.json, then /flow f.json approve drop");
    expect(s.events.filter((e) => e.type === "run_end")).toHaveLength(0);
    await runCommand("/flow f.json approve drop", s.host);
    expect(s.printed.at(-1)).toBe("flow f.json:\n  drop: accepted");
    const saved = JSON.parse(readFileSync(join(s.root, ".ah/flow-state/f.json.json"), "utf8"));
    const steps = parseFlow(JSON.stringify({ steps: [{ id: "drop", task: "drop both tables", done: "old table gone", approve: true }] }));
    expect(reconcile(steps, saved).drop).toEqual({ spec: expect.any(String), status: "pending" });
  });

  test("/flow plan: the agent writes the steps file, a malformed one gets one repair, nothing runs", async () => {
    const bad = JSON.stringify({ steps: [{ id: "a", task: "t", done: "d", needs: ["zz"] }] });
    const good = JSON.stringify({ steps: [{ id: "a", task: "add schema", done: "schema exists" }, { id: "b", task: "add api", done: "api works", needs: ["a"] }] });
    const s = setup([{ toolCalls: [{ name: "write_file", input: { path: "plan.json", content: bad } }] }, { text: "written" }, { toolCalls: [{ name: "write_file", input: { path: "plan.json", content: good } }] }, { text: "fixed" }], []);
    await runCommand("/flow plan.json plan build a todo api", s.host);
    expect(JSON.stringify(s.agent.messages)).toContain('needs \\"zz\\", which is not a step');
    expect(s.printed.at(-1)).toContain("flow plan.json: 2 steps");
    expect(s.printed.at(-1)).toContain("b (after a): add api");
    expect(existsSync(join(s.root, ".ah/flow-state/plan.json.json"))).toBe(false);
  });

  test("/loop schedules a command on an interval, refuses one self-paced or nested", async () => {
    const s = setup([], []);
    await runCommand("/loop 1s 2x /help", s.host);
    expect(s.printed.filter((p) => p === COMMAND_HELP)).toHaveLength(2);
    expect(s.events.filter((e) => e.type === "run_end")).toHaveLength(0);
    await runCommand("/loop /help", s.host);
    expect(s.printed.at(-1)).toContain("only on an interval");
    await runCommand("/loop 1s /loop 1s x", s.host);
    expect(s.printed.at(-1)).toContain("not /loop itself");
  });

  test("/graph answers from the code graph; unknown lines are not commands", async () => {
    const s = setup([], []);
    await runCommand("/graph add", s.host);
    expect(s.printed.at(-1)).toContain("math.ts:1 function add");
    expect(s.printed.at(-1)).toContain("in const twice");
    await runCommand("/graph", s.host);
    expect(s.printed.at(-1)).toContain("math.ts (5 lines)");
    expect(await runCommand("/unknown thing", s.host)).toBe(false);
    expect(await runCommand("fix the bug", s.host)).toBe(false);
  });
});

test("a stream cut off mid-response is a retryable error", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode("data: {}\n\n"));
      c.error(new Error("The socket connection was closed unexpectedly"));
    },
  });
  const seen: string[] = [];
  const err = await (async () => {
    for await (const d of sseData(body)) seen.push(d);
  })().catch((e) => e);
  expect(err).toBeInstanceOf(ProviderError);
  expect((err as ProviderError).retryable).toBe(true);
});

describe("command help and suggestions", () => {
  const run = (over: Partial<RunSummary>): RunSummary => ({
    runId: "r", outcome: "completed", finalText: "", turns: 3, toolCalls: 6, toolErrors: 0, usage: emptyUsage(),
    costUsd: null, wallMs: 1, ttftMs: null, changedFiles: [], ...over,
  });

  test("every command has a when-to-use line in /help", () => {
    for (const c of COMMANDS.filter((c) => c.name !== "/help")) expect(COMMAND_HELP).toContain(`use when ${c.when}`);
  });

  test("suggests the command that fits what the harness observed", () => {
    expect(suggestNext(run({ outcome: "max_turns" }))).toContain("/goal");
    expect(suggestNext(run({ outcome: "max_turns" }), true)).toBeNull();
    expect(suggestNext(run({ verdict: "failed" }))).toContain("/advisor");
    expect(suggestNext(run({ verdict: "unverified", changedFiles: ["a.ts"] }))).toContain("/verify");
    expect(suggestNext(run({ toolErrors: 4, toolCalls: 6 }))).toContain("/advisor");
    expect(suggestNext(run({ verdict: "verified", changedFiles: ["a.ts"] }))).toBeNull();
    expect(suggestNext(run({ outcome: "aborted", verdict: "failed" }))).toBeNull();
  });
});

test("ah chat Tab completion offers commands and their real arguments", async () => {
  const { complete } = await import("../src/cli/main.ts");
  const env = { registry: { runtimes: new Map([["llamacpp", { models: ["qwen.gguf"] }]]) } } as never;
  expect(complete("/adv", env, ".")[0]).toEqual(["/advisor"]);
  expect(complete("/advisor ", env, ".")[0]).toEqual(["off", "llamacpp/qwen.gguf"]);
  expect(complete("/advisor ll", env, ".")).toEqual([["llamacpp/qwen.gguf"], "ll"]);
  expect(complete("/loop 5", env, ".")[0]).toEqual(["5m"]);
  expect(complete("/graph src/tools/fs", env, process.cwd())[0]).toContain("src/tools/fs.ts");
  expect(complete("fix the bug", env, ".")[0]).toEqual([]);
});
