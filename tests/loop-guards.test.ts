import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "../src/agent/events.ts";
import { EvidenceLedger, type Observation } from "../src/agent/evidence.ts";
import { Agent, type AgentOptions } from "../src/agent/loop.ts";
import { StuckDetector } from "../src/agent/stuck.ts";
import { MockProvider, type MockTurn } from "../src/providers/mock.ts";
import { ToolRegistry } from "../src/tools/index.ts";

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

const bash = (command: string): MockTurn => ({ toolCalls: [{ name: "bash", input: { command } }] });
function agent(script: MockTurn[], o: Partial<AgentOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), "ah-guards-"));
  roots.push(root);
  const events: AgentEvent[] = [];
  const a = new Agent({
    provider: new MockProvider({ script }),
    model: "scripted",
    system: "sys",
    tools: new ToolRegistry(),
    toolContext: { root, bashTimeoutMs: 10_000, todos: [], readFiles: new Set(), media: {} },
    mode: "auto",
    maxTurns: 10,
    maxTokens: 1000,
    evidenceGate: false,
    onEvent: (e) => events.push(e),
    ...o,
  });
  return { a, events };
}
const texts = (a: Agent) => a.messages.flatMap((m) => m.content.flatMap((b) => (b.type === "tool_result" ? [b.content] : b.type === "text" ? [b.text] : [])));

const stuck = { nudgeAt: 3, resetAt: 5, window: 12 };

test("same call and result nudges at nudgeAt and resets the context at resetAt", async () => {
  const same = bash("echo same");
  const { a, events } = agent([same, same, same, same, same, { text: "notes" }, { text: "done" }], { stuck });
  await a.run("go");
  const ev = events.filter((e) => e.type === "stuck").slice(0, 3); // the mock script wraps around after the reset
  expect(ev.map((e) => e.type === "stuck" && e.count)).toEqual([3, 4, 5]);
  expect(ev.map((e) => e.type === "stuck" && e.reset)).toEqual([false, false, true]);
  expect(events.some((e) => e.type === "compaction" && e.strategy === "summarize")).toBe(true);
});

test("the stuck nudge is appended to the tool result, and absent when the output differs", async () => {
  const { a } = agent([bash("echo same"), bash("echo same"), bash("echo same"), { text: "done" }], { stuck });
  await a.run("go");
  expect(texts(a).filter((t) => t.includes("different approach"))).toHaveLength(1);
  const { a: b, events } = agent([bash("echo 1"), bash("echo 2"), bash("echo 3"), bash("echo 4"), { text: "done" }], { stuck });
  await b.run("go");
  expect(events.some((e) => e.type === "stuck")).toBe(false);
});

test("A,B,A,B alternation is detected; stuck off means no detection", () => {
  const d = new StuckDetector(stuck);
  const seq = ["a", "b", "a", "b"].map((x) => d.record("bash", { command: x }, x));
  expect(seq.map((v) => v?.kind)).toEqual([undefined, undefined, undefined, "alternate"]);
  // key order of the input does not matter
  const e = new StuckDetector({ ...stuck, nudgeAt: 2 });
  e.record("t", { a: 1, b: 2 }, "r");
  expect(e.record("t", { b: 2, a: 1 }, "r")?.kind).toBe("repeat");
});

test("failure streak counts only matching errors", () => {
  const fail = (content: string): Observation => ({ name: "bash", input: {}, summary: "x", isError: true, denied: false, content, changedFiles: [], turn: 1 });
  const l = new EvidenceLedger(null, 3);
  l.observe(fail("error: cannot find module './a.ts' at /tmp/x/1234"));
  l.observe(fail("error: cannot find module './b.ts' at /tmp/y/99"));
  l.observe(fail("error: cannot find module './c.ts' at /tmp/z/7"));
  expect(l.failureStreak).toBe(3); // same error modulo paths and numbers
  l.observe(fail("TypeError: x is not a function"));
  expect(l.failureStreak).toBe(1); // a different error restarts the streak
  l.observe(fail("error: cannot find module './d.ts' at /tmp/w/5"));
  expect(l.failureStreak).toBe(2); // matches one of the last few failures again
});

test("varied failures do not reset the context", async () => {
  const { a, events } = agent([bash("bun build one.ts"), bash("cat nope.txt"), bash("ls /nonexistent-dir"), bash("false"), { text: "done" }], { resetAfterFailures: 3 });
  await a.run("go");
  expect(events.some((e) => e.type === "compaction")).toBe(false);
});

test("a wrap-up note is injected once at the budget fraction", async () => {
  const { a } = agent([bash("echo 1"), bash("echo 2"), bash("echo 3"), bash("echo 4"), bash("echo 5"), { text: "done" }], { maxTurns: 5, budgetNoteAt: 0.8 });
  await a.run("go");
  expect(texts(a).filter((t) => t.includes("model turns left"))).toEqual(["[ah] 1 model turns left: finish the change, run the check, and summarise."]);
});

test("no note when budgetNoteAt is off", async () => {
  const { a } = agent([bash("echo 1"), bash("echo 2"), { text: "done" }], { maxTurns: 3 });
  await a.run("go");
  expect(texts(a).some((t) => t.includes("turns left"))).toBe(false);
});

test("wall-clock budget: note at the fraction, graceful stop at 100%", async () => {
  const slow = (command: string): MockTurn => bash(command);
  const { a, events } = agent([slow("sleep 0.5"), slow("sleep 0.5"), slow("sleep 0.5"), { text: "done" }], { wallTimeoutMs: 1000, budgetNoteAt: 0.4 });
  const r = await a.run("go");
  expect(r.outcome).toBe("timeout");
  expect(r.turns).toBeLessThan(4);
  expect(texts(a).some((t) => t.includes("seconds left"))).toBe(true);
  expect(events.some((e) => e.type === "notice" && e.text.includes("wall-clock"))).toBe(true);
});

test("wall-clock budget cuts a model call in flight and still ends with a run_end (timeout)", async () => {
  const root = mkdtempSync(join(tmpdir(), "ah-guards-"));
  roots.push(root);
  const events: AgentEvent[] = [];
  const a = new Agent({
    provider: new MockProvider({ script: [{ text: "x".repeat(16 * 40) }], chunkDelayMs: 50 }), // ~2 s of streaming
    model: "scripted",
    system: "sys",
    tools: new ToolRegistry(),
    toolContext: { root, bashTimeoutMs: 10_000, todos: [], readFiles: new Set(), media: {} },
    mode: "auto",
    maxTurns: 10,
    maxTokens: 1000,
    evidenceGate: false,
    wallTimeoutMs: 300,
    onEvent: (e) => events.push(e),
  });
  const t0 = performance.now();
  const r = await a.run("go");
  expect(r.outcome).toBe("timeout");
  expect(r.error).toBeUndefined();
  expect(performance.now() - t0).toBeLessThan(1500);
  expect(events.some((e) => e.type === "run_end")).toBe(true);
  expect(events.some((e) => e.type === "error")).toBe(false);
});
