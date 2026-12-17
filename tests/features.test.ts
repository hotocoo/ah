import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "../src/agent/commands.ts";
import { parseNotes, slotNotes } from "../src/agent/dream.ts";
import { checkCouldNotRun } from "../src/agent/review.ts";
import type { AgentEvent } from "../src/agent/events.ts";
import { Agent, type AgentOptions } from "../src/agent/loop.ts";
import { buildEnvironment, createSession } from "../src/app/session.ts";
import { benchFeatures } from "../src/bench/runner.ts";
import { checkSetting, defaultConfig, FEATURES, featureFlags, getPath, loadConfig, MAX_SELF_VERIFY_ROUNDS, SETTINGS } from "../src/config.ts";
import { emptyUsage, textOf, type StreamEvent } from "../src/core/types.ts";
import { memNode, MemoryStore, MIN_TRUST } from "../src/memory/store.ts";
import { MockProvider, type MockTurn } from "../src/providers/mock.ts";
import { ProviderError, type Provider } from "../src/providers/provider.ts";
import { ALL_TOOLS, ToolRegistry } from "../src/tools/index.ts";
import type { Tool } from "../src/tools/types.ts";

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));
const tmp = () => {
  const root = mkdtempSync(join(tmpdir(), "ah-features-"));
  roots.push(root);
  return root;
};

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
      yield { type: "done", message: { role: "assistant", content: [{ type: "text", text: replies.shift() ?? "MET" }] }, stopReason: "end_turn", usage: emptyUsage() };
    },
  } as unknown as Provider;
  return { reviewer: { provider, model: "judge" }, prompts };
}

function setup(script: MockTurn[], extra: Partial<AgentOptions> = {}, replies: string[] = [], tools: Tool[] = ALL_TOOLS) {
  const root = tmp();
  const events: AgentEvent[] = [];
  const r = reviewer(replies);
  const store = extra.memory?.store;
  const agent = new Agent({
    provider: new MockProvider({ script }),
    model: "scripted",
    system: "sys",
    tools: new ToolRegistry(tools),
    toolContext: { root, bashTimeoutMs: 10_000, todos: [], readFiles: new Set(), media: {}, memory: store ? { store, scopes: [root, "global"] } : undefined },
    mode: "auto",
    maxTurns: 12,
    maxTokens: 1000,
    onEvent: (e) => events.push(e),
    evidenceGate: false,
    reviewer: r.reviewer,
    ...extra,
    memory: extra.memory ? { ...extra.memory, scopes: [root, "global"] } : undefined,
  });
  const printed: string[] = [];
  return { root, agent, events, prompts: r.prompts, printed, host: { agent, root, run: (p: string, o?: { checks?: boolean }) => agent.run(p, o), print: (t: string) => void printed.push(t) } };
}

const write = (path: string): MockTurn => ({ toolCalls: [{ name: "write_file", input: { path, content: path } }] });
const verifies = (events: AgentEvent[]) => events.filter((e) => e.type === "review" && e.kind === "verify").length;

describe("feature toggles", () => {
  test("one list drives the defaults, the settings page and the all-off baseline", () => {
    const cfg = defaultConfig();
    for (const f of FEATURES) {
      expect(cfg.features[f.key]).toBe(f.default);
      expect(getPath(cfg, `features.${f.key}`)).toBe(f.default); // the server resets a cleared setting from here
      expect(SETTINGS.find((s) => s.key === `features.${f.key}`)?.type).toBe("boolean");
    }
    expect(Object.values(featureFlags(false)).every((v) => v === false)).toBe(true);
    expect(checkSetting("features.dream", false)).toBe(false);
    expect(() => checkSetting("features.dream", "no")).toThrow();
  });

  test("a project config flips one feature and keeps the other defaults", () => {
    const root = tmp();
    mkdirSync(join(root, ".ah"));
    writeFileSync(join(root, ".ah", "config.json"), JSON.stringify({ features: { selfVerify: false } }));
    const user = loadConfig(tmp()).features; // reads the real ~/.ah/config.json (loadConfig has no override); compared against itself, so any content passes
    expect(loadConfig(root).features).toEqual({ ...user, selfVerify: false });
  });

  test("a session reads config features; explicit options win; the cap on self-verify holds", async () => {
    const root = tmp();
    const cfg = { ...defaultConfig(), dataDir: root, defaultModel: "mock/scripted", runtimes: { endpoints: [], scan: false }, hardwareSampling: { enabled: false, intervalMs: 1000 }, selfVerifyRounds: 9, features: { ...featureFlags(), parallelTools: false, extensions: false } };
    const env = await buildEnvironment({ cfg, offline: true, live: false });
    const opts = async (features?: Record<string, boolean>) => ((await createSession(env, { root, features })).agent as unknown as { o: AgentOptions }).o;
    const a = await opts();
    expect(a.parallelTools).toBe(false);
    expect(a.selfVerifyRounds).toBe(MAX_SELF_VERIFY_ROUNDS);
    expect(a.memory?.links).toBe(true);
    const b = await opts({ parallelTools: true, selfVerify: false, dream: false, memoryLinks: false });
    expect([b.parallelTools, b.selfVerifyRounds, b.dreamNotes, b.memory?.links]).toEqual([true, 0, 0, false]);
    expect((await opts({ memory: false })).memory).toBeUndefined();
  });

  test("bench trials run without memory, extensions or self-verify unless self-verify is asked for", () => {
    expect(benchFeatures()).toEqual({ memory: false, extensions: false, selfVerify: false });
    expect(benchFeatures({ selfVerify: true, memory: true }).selfVerify).toBe(true);
    expect(benchFeatures({ memory: true }).memory).toBe(false);
    // What the report records is what a trial runs with: the user's config, then bench flags, then the fixed three.
    expect(benchFeatures({ compactTools: false }, { ...featureFlags(), parallelTools: false, selfVerify: true })).toEqual({ ...featureFlags(), parallelTools: false, compactTools: false, memory: false, extensions: false, selfVerify: false });
  });
});

describe("several tool calls in one turn", () => {
  const log: string[] = [];
  const tool = (name: string, readOnly: boolean): Tool => ({
    readOnly,
    spec: { name, description: name, inputSchema: { type: "object", properties: { id: { type: "string" } } } },
    async run(input) {
      log.push(`start ${input.id}`);
      await new Promise((r) => setTimeout(r, 15));
      log.push(`end ${input.id}`);
      return { content: String(input.id) };
    },
  });
  const turn: MockTurn = {
    toolCalls: [
      { name: "look", input: { id: "a" } },
      { name: "look", input: { id: "b" } },
      { name: "change", input: { id: "w" } },
      { name: "look", input: { id: "c" } },
    ],
  };
  const tools = [tool("look", true), tool("change", false)];

  test("consecutive reads run together; a write runs alone, in call order; results keep call order", async () => {
    log.length = 0;
    const s = setup([turn, { text: "done" }], {}, [], tools);
    await s.agent.run("go");
    expect(log).toEqual(["start a", "start b", "end a", "end b", "start w", "end w", "start c", "end c"]);
    const results = s.agent.messages[2]!.content.map((b) => (b.type === "tool_result" ? b.content : ""));
    expect(results).toEqual(["a", "b", "w", "c"]);
  });

  test("parallelTools off runs every call in turn", async () => {
    log.length = 0;
    await setup([turn, { text: "done" }], { parallelTools: false }, [], tools).agent.run("go");
    expect(log).toEqual(["start a", "end a", "start b", "end b", "start w", "end w", "start c", "end c"]);
  });
});

describe("self-verify", () => {
  test("a run that changed files is judged; NOT MET sends the model back with the reasons", async () => {
    const s = setup([write("a.txt"), { text: "Done." }, write("b.txt"), { text: "Both exist." }], { selfVerifyRounds: 3 }, ["NOT MET\nb.txt is missing", "MET"]);
    const r = await s.agent.run("create a.txt and b.txt");
    expect(r.outcome).toBe("completed");
    expect(r.changedFiles.sort()).toEqual(["a.txt", "b.txt"]);
    expect(verifies(s.events)).toBe(2);
    expect(JSON.stringify(s.agent.messages)).toContain("b.txt is missing");
    expect(s.prompts[0]).toContain("<goal>\ncreate a.txt and b.txt\n</goal>");
    // The prompt ends on the instruction with the goal restated, after the transcript (a small model continues whatever comes last).
    const end = s.prompts[0]!.slice(s.prompts[0]!.lastIndexOf("</transcript>"));
    expect(end).toContain("Judge this goal and nothing else:\ncreate a.txt and b.txt");
    expect(end.trimEnd()).toEndWith("what is missing.");
    expect(s.prompts[0]).toContain("> ## assistant"); // the transcript is a quotation, not a conversation to carry on
  });

  test("it stops at the cap, tells the model once more and says so in a notice", async () => {
    const stuck = Array.from({ length: 6 }, () => "NOT MET\nstill wrong");
    const s = setup([write("a.txt"), { text: "1" }, { text: "2" }, { text: "3" }, { text: "4" }, { text: "5" }], { selfVerifyRounds: 2 }, stuck);
    const r = await s.agent.run("make it right");
    expect(r.outcome).toBe("completed");
    expect(verifies(s.events)).toBe(2);
    expect(r.finalText).toBe("3"); // two checks, two more turns, then the run ends
    expect(s.events.some((e) => e.type === "notice" && e.text.includes("still not met after 2 independent checks"))).toBe(true);
    expect(JSON.stringify(s.agent.messages)).toContain("This was the last independent check");
  });

  test("no check when nothing changed, when it is off, or when a goal has its own gate", async () => {
    const quiet = setup([{ text: "Nothing to do." }], { selfVerifyRounds: 3 });
    await quiet.agent.run("explain the code");
    const off = setup([write("a.txt"), { text: "Done." }]);
    await off.agent.run("write a.txt");
    expect(quiet.prompts.length + off.prompts.length).toBe(0);
    const goal = setup([write("a.txt"), { text: "Done." }], { selfVerifyRounds: 3 }, ["MET"]);
    goal.agent.setGoal("a.txt exists");
    await goal.agent.run("write a.txt");
    expect(goal.prompts).toHaveLength(1); // the goal gate alone
  });

  test("a reviewer that fails or gives no verdict does not fail the run or send the model back", async () => {
    const vague = setup([write("a.txt"), { text: "Done." }, { text: "extra" }], { selfVerifyRounds: 3 }, ["Looks plausible to me.", "Still looks fine."]);
    const r = await vague.agent.run("write a.txt");
    expect([r.outcome, r.finalText, r.turns]).toEqual(["completed", "Done.", 2]);
    // Asked once more, with the first reply shown; two replies without a verdict are no judgement.
    expect(vague.prompts).toHaveLength(2);
    expect(vague.prompts[1]).toContain("Your last reply was not a verdict:\n<reply>\nLooks plausible to me.");
    // A verdict on the second ask counts.
    const second = setup([write("a.txt"), { text: "Done." }, write("b.txt"), { text: "Both." }], { selfVerifyRounds: 3 }, ["I will read the file.", "NOT MET\nb.txt is missing", "MET"]);
    expect((await second.agent.run("write a.txt and b.txt")).finalText).toBe("Both.");
    expect(JSON.stringify(second.agent.messages)).toContain("b.txt is missing");
    expect(vague.events.some((e) => e.type === "notice" && e.text.startsWith("self-verify: no verdict"))).toBe(true);
    const down = setup([write("a.txt"), { text: "Done." }, { text: "extra" }], { selfVerifyRounds: 3 });
    const broken = { model: "judge", provider: { stream: () => { throw new Error("advisor endpoint down"); } } as unknown as Provider };
    down.agent.setReviewer(broken);
    const r2 = await down.agent.run("write a.txt");
    expect([r2.outcome, r2.finalText]).toEqual(["completed", "Done."]);
    expect(down.events.some((e) => e.type === "notice" && e.text.includes("advisor endpoint down"))).toBe(true);
  });

  test("a check whose runner is missing did not fail: the judge reads the diff instead", async () => {
    const r = (code: number, stderr: string) => ({ code, stdout: "", stderr });
    expect(checkCouldNotRun("python3 -m pytest -q", r(1, "/usr/bin/python3: No module named pytest"))).toBe(true);
    expect(checkCouldNotRun("python3 -m pytest -q", r(1, "ModuleNotFoundError: No module named 'duration'"))).toBe(false); // the code under test is broken
    expect(checkCouldNotRun("cargo test", r(127, "sh: cargo: command not found"))).toBe(true);
    expect(checkCouldNotRun("bun test", r(1, "1 fail"))).toBe(false);
    const s = setup([write("a.txt"), { text: "Done." }, { text: "extra" }], { selfVerifyRounds: 3, testCommand: "no-such-test-runner-xyz" }, ["MET"]);
    const run = await s.agent.run("write a.txt");
    expect([run.finalText, verifies(s.events)]).toEqual(["Done.", 1]);
    expect(s.prompts[0]).toContain("This check could not run here");
    const review = s.events.find((e) => e.type === "review") as Extract<AgentEvent, { type: "review" }>;
    expect([review.met, review.text.startsWith("`no-such-test-runner-xyz` could not run here")]).toEqual([true, true]);
  });

  test("outside auto mode the check judges from the diff and does not run the test command", async () => {
    const s = setup([write("a.txt"), { text: "Done." }], { selfVerifyRounds: 1, testCommand: "exit 3", mode: "ask", approve: async () => true }, ["MET"]);
    await s.agent.run("write a.txt");
    expect(s.prompts[0]).toContain("No test command detected");
    const auto = setup([write("a.txt"), { text: "Done." }, { text: "Still done." }], { selfVerifyRounds: 1, testCommand: "exit 3" }, ["MET"]);
    await auto.agent.run("write a.txt");
    expect(auto.prompts[0]).toContain("$ exit 3");
  });
});

describe("memory links", () => {
  test("a session maps what each run recalled, learned and changed; /memory prints it", async () => {
    const store = new MemoryStore(":memory:");
    const s = setup([{ toolCalls: [{ name: "memory_save", input: { text: "the invoice total is kept in cents" } }] }, write("invoice.ts"), { text: "Done." }], { memory: { store, scopes: [], links: true } });
    const old = store.save({ scope: s.root, kind: "lesson", text: "pagination pages start at one" });
    await s.agent.run("fix the pagination of invoices");
    const map = store.sessionMap(s.agent.sessionId);
    expect(map.runs).toHaveLength(1);
    const run = map.runs[0]!;
    expect(run.verdict).toBe("unverified");
    expect(run.recalled.map((m) => m.id)).toEqual([old]);
    expect(run.learned.map((m) => m.text)).toEqual(["the invoice total is kept in cents"]);
    expect(run.changed).toEqual(["invoice.ts"]);
    await runCommand("/memory", s.host);
    expect(s.printed[0]).toContain(`recalled #${old} [lesson`);
    expect(s.printed[0]).toContain("changed invoice.ts");
    // A deleted memory leaves no dangling edge.
    store.delete(old);
    expect(store.sessionMap(s.agent.sessionId).runs[0]!.recalled).toEqual([]);
    expect(store.db.query("SELECT COUNT(*) AS n FROM links WHERE dst = ?").get(memNode(old))).toEqual({ n: 0 });
  });

  test("with links off nothing is recorded and /memory says so", async () => {
    const store = new MemoryStore(":memory:");
    const s = setup([write("a.txt"), { text: "Done." }], { memory: { store, scopes: [] } });
    await s.agent.run("write a.txt");
    expect(store.db.query("SELECT COUNT(*) AS n FROM links").get()).toEqual({ n: 0 });
    await runCommand("/memory", s.host);
    expect(s.printed[0]).toContain("memory links are off");
  });
});

describe("dream", () => {
  test("notes are parsed one per bullet, capped", () => {
    expect(parseNotes("Here:\n- one\n* two\n- three\nnot a note", 2)).toEqual(["one", "two"]);
    expect(parseNotes("NONE", 3)).toEqual([]);
    expect(parseNotes("- same\n- same\n- other", 3)).toEqual(["same", "other"]);
  });

  test("/dream forgets what lost trust, saves capped notes, and the next run recalls them", async () => {
    const store = new MemoryStore(":memory:");
    const s = setup([write("a.txt"), { text: "Done." }, { text: "Use bun." }], { memory: { store, scopes: [], links: true }, dreamNotes: 2 }, ["- Run the checks with bun test, never npm test\n- The lockfile is bun.lock\n- a third fact"]);
    store.save({ scope: s.root, kind: "note", text: "a wrong claim", trust: MIN_TRUST / 2 });
    await s.agent.run("write a.txt");
    await runCommand("/dream", s.host);
    expect(s.printed[0]).toContain("dream: 2 notes saved");
    expect(s.printed[0]).toContain("forgot 1 memory that had lost trust\n  - a wrong claim");
    const kept = store.list([s.root]);
    expect(kept.map((m) => m.text)).not.toContain("a wrong claim"); // ids are reused, so compare text
    expect(kept.map((m) => [m.kind, m.scope, m.text])).toContainEqual(["note", s.root, "Run the checks with bun test, never npm test"]);
    expect(kept).toHaveLength(2);
    expect(store.sessionMap(s.agent.sessionId).dreamed).toHaveLength(2);
    // Nothing ran since: a second dream does not call the model again.
    await runCommand("/dream", s.host);
    expect(s.printed[1]).toContain("dream cannot run here");
    expect(s.prompts).toHaveLength(1);
    expect(s.prompts[0]!.slice(s.prompts[0]!.lastIndexOf("</transcript>"))).toContain("Do not summarise or continue the transcript");
    // The dream saw the harness's session map, not only the transcript.
    expect(s.prompts[0]).toContain("changed a.txt");
    await s.agent.run("which command runs the checks: npm test?");
    const recalled = s.events.filter((e) => e.type === "memory_recall").at(-1) as Extract<AgentEvent, { type: "memory_recall" }>;
    expect(recalled.memories.map((m) => m.text)).toContain("Run the checks with bun test, never npm test");
    // A later dream that repeats a note already held reports only what is new.
    const again = await s.agent.dream();
    expect(again?.notes).toEqual([]);
  });

  test("notes arrive through the remember tool (native, or written as text); empty slots are not notes", async () => {
    expect(slotNotes({ convention: "Pages are 1-based", pitfall: " NONE. ", other: "x" }, 3)).toEqual(["Convention: Pages are 1-based"]);
    expect(parseNotes("- convention: NONE\n- pitfall: none.\n- Pitfall: run bun test, not npm test", 3)).toEqual(["Pitfall: run bun test, not npm test"]);
    const store = new MemoryStore(":memory:");
    const s = setup([{ text: "hi" }], { memory: { store, scopes: [] }, dreamNotes: 3 });
    await s.agent.run("hello");
    let offered: string[] = [];
    const call = (content: unknown[]) => ({
      model: "judge",
      provider: {
        async *stream(req: { tools: { name: string }[] }) {
          offered = req.tools.map((t) => t.name);
          yield { type: "done", message: { role: "assistant", content }, stopReason: "tool_use", usage: emptyUsage() };
        },
      } as unknown as Provider,
    });
    s.agent.setReviewer(call([{ type: "tool_call", id: "1", name: "remember", input: { convention: "Money is kept in cents", pitfall: "NONE" } }]));
    expect((await s.agent.dream())?.notes.map((n) => n.text)).toEqual(["Convention: Money is kept in cents"]);
    expect(offered).toEqual(["remember"]);
    // The same call written as text by a model without native tool calls is recovered.
    await s.agent.run("again");
    s.agent.setReviewer(call([{ type: "text", text: '<tool_call>\n{"name": "remember", "arguments": {"convention": "NONE", "pitfall": "The sandbox blocks writes outside the workspace"}}\n</tool_call>' }]));
    expect((await s.agent.dream())?.notes.map((n) => n.text)).toEqual(["Pitfall: The sandbox blocks writes outside the workspace"]);
  });

  test("a verdict given through the verdict tool counts like one given as text", async () => {
    const s = setup([write("a.txt"), { text: "Done." }, write("b.txt"), { text: "Both." }], { selfVerifyRounds: 3 });
    const replies: unknown[][] = [[{ type: "tool_call", id: "1", name: "verdict", input: { verdict: "NOT MET", reason: "b.txt is missing" } }], [{ type: "tool_call", id: "2", name: "verdict", input: { verdict: "MET", reason: "" } }]];
    s.agent.setReviewer({ model: "judge", provider: { async *stream() { yield { type: "done", message: { role: "assistant", content: replies.shift() }, stopReason: "tool_use", usage: emptyUsage() }; } } as unknown as Provider });
    expect((await s.agent.run("write a.txt and b.txt")).finalText).toBe("Both.");
    expect(JSON.stringify(s.agent.messages)).toContain("b.txt is missing");
    expect(verifies(s.events)).toBe(2);
    // A verdict call whose arguments do not parse is asked for again as text, not thrown.
    let n = 0;
    s.agent.setReviewer({ model: "judge", provider: { async *stream() { if (n++ === 0) throw new ProviderError("tool verdict arguments are not valid JSON", "judge", undefined, true, "invalid_tool_json"); yield { type: "done", message: { role: "assistant", content: [{ type: "text", text: "MET" }] }, stopReason: "end_turn", usage: emptyUsage() }; } } as unknown as Provider });
    expect((await s.agent.verify("a.txt exists")).met).toBe(true);
  });

  test("it does not run before any task, in read-only mode, when off, or without memory", async () => {
    const store = new MemoryStore(":memory:");
    const fresh = setup([{ text: "hi" }], { memory: { store, scopes: [] }, dreamNotes: 2 }, ["- x"]);
    expect(await fresh.agent.dream()).toBeNull();
    await fresh.agent.run("hello");
    fresh.agent.setMode("read-only");
    expect(await fresh.agent.dream()).toBeNull();
    const off = setup([{ text: "hi" }], { memory: { store, scopes: [] }, dreamNotes: 0 }, ["- x"]);
    await off.agent.run("hello");
    await runCommand("/dream", off.host);
    expect(off.printed[0]).toContain("dream cannot run here");
    const bare = setup([{ text: "hi" }], { dreamNotes: 2 }, ["- x"]);
    await bare.agent.run("hello");
    expect(await bare.agent.dream()).toBeNull();
    expect(fresh.prompts.length + off.prompts.length + bare.prompts.length).toBe(0);
    expect(store.list(["global", fresh.root, off.root])).toEqual([]);
  });
});
