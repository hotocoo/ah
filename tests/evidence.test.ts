import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "../src/agent/events.ts";
import { EvidenceLedger, maskedFailure, type Observation } from "../src/agent/evidence.ts";
import { Agent } from "../src/agent/loop.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { MockProvider, type MockTurn } from "../src/providers/mock.ts";
import { ProviderError, type Provider } from "../src/providers/provider.ts";
import { syntaxNote } from "../src/tools/fs.ts";
import { ToolRegistry } from "../src/tools/index.ts";

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

const obs = (o: Partial<Observation>): Observation => ({ name: "bash", input: {}, summary: "x", isError: false, denied: false, content: "", changedFiles: [], turn: 1, ...o });

describe("evidence ledger", () => {
  test("verdicts follow observed checks, not claims", () => {
    const l = new EvidenceLedger("bun run test");
    expect(l.verdict(true)).toBe("none");
    l.observe(obs({ name: "edit_file", summary: "edit a.ts", changedFiles: ["a.ts"] }));
    expect(l.verdict(true)).toBe("unverified");
    expect(l.unverified()).toEqual({ files: ["a.ts"], lastFailed: false });
    l.observe(obs({ input: { command: "bun run test" }, summary: "$ bun run test", isError: true, content: "$ bun run test\nerror: expected 3 got 2" }));
    expect(l.verdict(true)).toBe("failed");
    l.observe(obs({ name: "edit_file", summary: "edit a.ts", changedFiles: ["a.ts"] }));
    l.observe(obs({ input: { command: "bun run test" }, summary: "$ bun run test" }));
    expect(l.verdict(true)).toBe("verified");
    expect(l.verdict(false)).toBe("failed");
    const lessons = l.lessons("verified");
    expect(lessons).toHaveLength(1);
    expect(lessons[0]!.text).toContain('failed with "error: expected 3 got 2"');
    expect(lessons[0]!.text).toContain("Resolved by: edit a.ts");
    expect(l.lessons("unverified")).toEqual([]);
  });

  test("a failing check in a test the model wrote says the test may be wrong, once per file", () => {
    const l = new EvidenceLedger();
    const fail = { name: "run_tests", input: {}, isError: true, content: "src/paginate.test.ts:\n(fail) handles empty array" };
    expect(l.ownTestNote(fail)).toBe(""); // not written in this run
    l.observe(obs({ name: "write_file", changedFiles: ["src/paginate.test.ts"] }));
    expect(l.ownTestNote(fail)).toContain("src/paginate.test.ts, which you wrote or changed in this session");
    expect(l.ownTestNote(fail)).toBe("");
    expect(l.ownTestNote({ ...fail, isError: false })).toBe("");
  });

  test("a check whose runner is not installed decides nothing and is flagged once", () => {
    const l = new EvidenceLedger("python3 -m pytest -q");
    l.observe(obs({ name: "write_file", changedFiles: ["wrap.py"] }));
    const missing = { name: "run_tests", input: {}, isError: true, content: "$ python3 -m pytest -q\n[stderr]\npython3.15: No module named pytest\n[exit 1]" };
    l.observe(obs({ ...missing, summary: "run tests" }));
    expect(l.unverified()).toEqual({ files: ["wrap.py"], lastFailed: false }); // not a failed check
    expect(l.runnerNote(missing)).toContain("could not run");
    expect(l.runnerNote(missing)).toBe("");
    const notFound = { name: "bash", input: { command: "cd /w && cargo test" }, isError: true, content: "sh: cargo: command not found\n[exit 127]" };
    expect(new EvidenceLedger().couldNotRun(notFound)).toBe(true);
    const realFail = { name: "bash", input: { command: "python3 -m pytest -q" }, isError: true, content: "E   ModuleNotFoundError: No module named 'wrap'\n[exit 2]" };
    expect(l.couldNotRun(realFail)).toBe(false); // the code under test is missing: a real failure
    l.observe(obs({ ...realFail, summary: "$ python3 -m pytest -q" }));
    expect(l.unverified()?.lastFailed).toBe(true);
  });

  test("compiler runs are checks; a failure hidden behind `; echo exit=$?` still fails", () => {
    const l = new EvidenceLedger();
    const cmd = 'cd /w && clang -Wall -o t rle.c test_rle.c && ./t .; echo "exit=$?"';
    expect(l.isCheck({ name: "bash", input: { command: cmd } })).toBe(true);
    expect(l.isCheck({ name: "bash", input: { command: "gcc -o x x.c" } })).toBe(true);
    expect(l.isCheck({ name: "bash", input: { command: "python3 -m unittest discover -s tests" } })).toBe(true);
    expect(l.isCheck({ name: "bash", input: { command: "cat succinct.txt" } })).toBe(false);
    l.observe(obs({ name: "edit_file", changedFiles: ["rle.c"] }));
    l.observe(obs({ input: { command: cmd }, summary: "$ clang", content: "FAIL test_rle.c:12: r == 4\nexit=1\n[exit 0]" }));
    expect(l.unverified()?.lastFailed).toBe(true);
    l.observe(obs({ input: { command: cmd }, summary: "$ clang", content: "all tests passed\nexit=0\n[exit 0]" }));
    expect(l.unverified()).toBeNull();
    expect(maskedFailure({ input: { command: "make test" }, content: "exit=1" })).toBe(false); // no $? in the command
  });

  test("immediate retries teach nothing; non-check shell commands are not evidence", () => {
    const l = new EvidenceLedger();
    l.observe(obs({ name: "edit_file", isError: true, content: "old_string not found" }));
    l.observe(obs({ name: "edit_file", changedFiles: ["b.ts"] }));
    l.observe(obs({ input: { command: "grep -c foo b.ts" } }));
    expect(l.verdict(true)).toBe("unverified");
    expect(l.lessons("verified")).toEqual([]);
    expect(l.isCheck({ name: "bash", input: { command: "cargo test -q" } })).toBe(true);
    expect(l.isCheck({ name: "bash", input: { command: "ls" } })).toBe(false);
  });
});

test("syntaxNote flags broken TS and ignores other files", () => {
  expect(syntaxNote("/x/a.ts", "export const a = (1;")).toContain("syntax error");
  expect(syntaxNote("/x/a.ts", "export const a = 1;")).toBe("");
  expect(syntaxNote("/x/a.md", "(((")).toBe("");
});

test("syntaxNote checks JSON in-process and other languages with installed parsers", () => {
  expect(syntaxNote("/x/tsconfig.json", "{// comment\n}")).toBe("");
  expect(syntaxNote("/x/.eslintrc.json", '{/* c */ "a": [1,],}')).toBe("");
  expect(syntaxNote("/x/a.json", '{"a": }')).toContain("syntax error");
  expect(syntaxNote("/x/a.sh", "if then\n")).toContain("syntax error");
  expect(syntaxNote("/x/a.sh", "echo ok\n")).toBe("");
  if (Bun.which("python3")) {
    expect(syntaxNote("/x/a.py", "def f(:\n  pass\n")).toContain("line 1");
    expect(syntaxNote("/x/a.py", "x = 1\n")).toBe("");
  }
});

function setup(script: MockTurn[], memory?: MemoryStore, gateRetries?: number) {
  const root = mkdtempSync(join(tmpdir(), "ah-evidence-"));
  roots.push(root);
  writeFileSync(join(root, "math.ts"), "export const add = (a: number, b: number) => a - b;\n");
  const events: AgentEvent[] = [];
  const agent = new Agent({
    provider: new MockProvider({ script }),
    model: "scripted",
    system: "sys",
    tools: new ToolRegistry(),
    toolContext: { root, bashTimeoutMs: 10_000, todos: [], readFiles: new Set(), media: {} },
    mode: "auto",
    maxTurns: 10,
    maxTokens: 1000,
    onEvent: (e) => events.push(e),
    memory: memory ? { store: memory, scopes: [root, "global"] } : undefined,
    gateRetries,
  });
  return { root, agent, events };
}

describe("evidence gate and memory", () => {
  test("a run that edits without a check is asked to verify once", async () => {
    const { agent, events } = setup([
      { toolCalls: [{ name: "read_file", input: { path: "math.ts" } }] },
      { toolCalls: [{ name: "edit_file", input: { path: "math.ts", old_string: "a - b", new_string: "a + b" } }] },
      { text: "Done." },
      { toolCalls: [{ name: "bash", input: { command: "bun build math.ts --outdir out" } }] },
      { text: "Done, build passes." },
    ]);
    const r = await agent.run("fix add");
    expect(r.outcome).toBe("completed");
    expect(r.verdict).toBe("verified");
    expect(events.filter((e) => e.type === "evidence_gate")).toHaveLength(1);
  });

  test("a run with checks off (a /flow plan) is not gated on the project's check", async () => {
    const { agent, events } = setup([{ toolCalls: [{ name: "write_file", input: { path: "plan.json", content: "{}" } }] }, { text: "Wrote the plan." }]);
    const r = await agent.run("write a plan", { checks: false });
    expect(r.outcome).toBe("completed");
    expect(events.filter((e) => e.type === "evidence_gate")).toHaveLength(0);
  });

  test("a failing check sends the model back, with the failure, up to gateRetries more times", async () => {
    const failing = { toolCalls: [{ name: "bash", input: { command: "bun build nope.ts --outdir out" } }] };
    const { agent, events } = setup(
      [
        { toolCalls: [{ name: "read_file", input: { path: "math.ts" } }] },
        { toolCalls: [{ name: "edit_file", input: { path: "math.ts", old_string: "a - b", new_string: "a + b" } }] },
        failing,
        { text: "Done." },
        failing,
        { text: "Done, really." },
        failing,
        { text: "Still done." },
      ],
      undefined,
      2,
    );
    const r = await agent.run("fix add");
    expect(events.filter((e) => e.type === "evidence_gate")).toHaveLength(3);
    expect(r.verdict).toBe("failed");
    expect(JSON.stringify(agent.messages)).toContain("What failed:");
  });

  test("a heredoc write is a change, not a check", async () => {
    const { isCheckCommand } = await import("../src/agent/evidence.ts");
    expect(isCheckCommand("cat > src/db.ts << 'EOF'\n// run the tests, build, check\nEOF")).toBe(false);
    expect(isCheckCommand("cd /w && bun test --no-watch 2>&1")).toBe(true);
    expect(isCheckCommand('echo "all tests pass"')).toBe(false);
    expect(isCheckCommand("FOO=1 go test ./...")).toBe(true);
  });

  test("verified lessons are stored, recalled and reinforced", async () => {
    const mem = new MemoryStore(":memory:");
    const { root, agent } = setup(
      [
        { toolCalls: [{ name: "read_file", input: { path: "math.ts" } }] },
        { toolCalls: [{ name: "bash", input: { command: "bun build missing.ts --outdir out" } }] },
        { toolCalls: [{ name: "write_file", input: { path: "missing.ts", content: "export {};\n" } }] },
        { toolCalls: [{ name: "bash", input: { command: "bun build missing.ts --outdir out" } }] },
        { text: "Build fixed." },
      ],
      mem,
    );
    const r = await agent.run("make the build pass");
    expect(r.verdict).toBe("verified");
    const stored = mem.list([root]);
    expect(stored.some((m) => m.kind === "lesson" && m.text.includes("write missing.ts"))).toBe(true);
    const hit = mem.search("build missing", [root, "global"]);
    expect(hit[0]!.kind).toBe("lesson");
    const before = hit[0]!.trust;
    mem.reinforce([hit[0]!.id], "verified");
    expect(mem.search("build missing", [root])[0]!.trust).toBeGreaterThan(before);
    mem.reinforce([hit[0]!.id], "failed");
    mem.reinforce([hit[0]!.id], "failed");
    expect(mem.search("build missing", [root])[0]!.trust).toBeLessThan(before);
  });
});

test("forced compaction keeps harness evidence above the model's summary", async () => {
  const root = mkdtempSync(join(tmpdir(), "ah-evidence-"));
  roots.push(root);
  writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
  const mock = new MockProvider({
    script: [
      { toolCalls: [{ name: "read_file", input: { path: "a.ts" } }] },
      { toolCalls: [{ name: "bash", input: { command: "bun build nope.ts --outdir out" } }] },
      { toolCalls: [{ name: "edit_file", input: { path: "a.ts", old_string: "1", new_string: "2" } }] },
      { toolCalls: [{ name: "list_dir", input: {} }] },
      { toolCalls: [{ name: "list_dir", input: {} }] },
      { toolCalls: [{ name: "list_dir", input: {} }] },
      { text: "I am certain everything works." }, // compaction summary (a claim)
      { text: "Done." },
    ],
  });
  let calls = 0;
  // The 7th request overflows the real context once, forcing summarisation.
  const provider: Provider = Object.assign(Object.create(Object.getPrototypeOf(mock)), mock, {
    stream(req: Parameters<Provider["stream"]>[0]) {
      if (++calls === 7) throw new ProviderError("context length exceeded", "mock", 400, false, "context_overflow");
      return mock.stream(req);
    },
  });
  const agent = new Agent({
    provider,
    model: "scripted",
    system: "sys",
    tools: new ToolRegistry(),
    toolContext: { root, bashTimeoutMs: 10_000, todos: [], readFiles: new Set(), media: {} },
    mode: "auto",
    maxTurns: 10,
    maxTokens: 1000,
    evidenceGate: false,
  });
  await agent.run("change a");
  const first = agent.messages[0]!.content[0] as { text: string };
  expect(first.text).toContain('<evidence source="harness">');
  expect(first.text).toContain("Still failing: `$ bun build nope.ts --outdir out`");
  expect(first.text).toContain("Changed since the last passing check: a.ts");
  expect(first.text.indexOf("<evidence")).toBeLessThan(first.text.indexOf("<notes source=\"model\">"));
});

test("a streak of failed actions starts a fresh episode from task and evidence", async () => {
  const root = mkdtempSync(join(tmpdir(), "ah-evidence-"));
  roots.push(root);
  const fail = { toolCalls: [{ name: "bash", input: { command: "bun build missing.ts --outdir out" } }] };
  const events: AgentEvent[] = [];
  const agent = new Agent({
    provider: new MockProvider({ script: [fail, fail, fail, { text: "notes: tried building missing.ts three times" }, { text: "Stopping; missing.ts does not exist." }] }),
    model: "scripted",
    system: "sys",
    tools: new ToolRegistry(),
    toolContext: { root, bashTimeoutMs: 10_000, todos: [], readFiles: new Set(), media: {} },
    mode: "auto",
    maxTurns: 10,
    maxTokens: 1000,
    resetAfterFailures: 3,
    onEvent: (e) => events.push(e),
  });
  const r = await agent.run("build the project");
  expect(r.outcome).toBe("completed");
  expect(events.some((e) => e.type === "compaction" && e.strategy === "summarize")).toBe(true);
  const head = (agent.messages[0]!.content[0] as { text: string }).text;
  expect(head).toContain("<task>\nbuild the project\n</task>");
  expect(head).toContain("Still failing: `$ bun build missing.ts --outdir out`");
});

test("a reply cut off at the output limit is continued, not accepted as the end", async () => {
  const root = mkdtempSync(join(tmpdir(), "ah-evidence-"));
  roots.push(root);
  const agent = new Agent({
    provider: new MockProvider({ script: [{ text: "let me think about this very carefully and", stopReason: "max_tokens" }, { text: "Answer: 42." }] }),
    model: "scripted",
    system: "sys",
    tools: new ToolRegistry(),
    toolContext: { root, bashTimeoutMs: 10_000, todos: [], readFiles: new Set(), media: {} },
    mode: "auto",
    maxTurns: 5,
    maxTokens: 100,
  });
  const r = await agent.run("q");
  expect(r.outcome).toBe("completed");
  expect(r.finalText).toBe("Answer: 42.");
});

test("compaction forgets read_file results, so a read after it returns content again", async () => {
  const root = mkdtempSync(join(tmpdir(), "ah-evidence-"));
  roots.push(root);
  writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
  const read = { toolCalls: [{ name: "read_file", input: { path: "a.ts" } }] };
  const mock = new MockProvider({ script: [read, read, { text: "notes: read a.ts" }, read, { text: "Done." }] });
  let calls = 0;
  const provider: Provider = Object.assign(Object.create(Object.getPrototypeOf(mock)), mock, {
    stream(req: Parameters<Provider["stream"]>[0]) {
      if (++calls === 3) throw new ProviderError("context length exceeded", "mock", 400, false, "context_overflow");
      return mock.stream(req);
    },
  });
  const events: AgentEvent[] = [];
  const agent = new Agent({
    provider,
    model: "scripted",
    system: "sys",
    tools: new ToolRegistry(),
    toolContext: { root, bashTimeoutMs: 10_000, todos: [], readFiles: new Set(), media: {} },
    mode: "auto",
    maxTurns: 10,
    maxTokens: 1000,
    evidenceGate: false,
    onEvent: (e) => events.push(e),
  });
  await agent.run("look at a");
  const previews = events.flatMap((e) => (e.type === "tool_end" ? [(e as { preview?: string }).preview ?? ""] : []));
  expect(previews).toHaveLength(3);
  expect(previews[1]).toContain("unchanged since your read_file");
  expect(previews[2]).toContain("export const a = 1");
});
