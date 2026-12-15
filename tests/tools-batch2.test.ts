import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "../src/agent/loop.ts";
import { MockProvider } from "../src/providers/mock.ts";
import { ProviderError, type Provider } from "../src/providers/provider.ts";
import { DEFAULT_READ_LINES } from "../src/tools/fs.ts";
import { ToolRegistry } from "../src/tools/index.ts";
import { SPILL_VIEW_CHARS } from "../src/tools/spill.ts";
import { MAX_OUTPUT_CHARS, type ToolContext } from "../src/tools/types.ts";

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));
const mk = () => {
  const r = mkdtempSync(join(tmpdir(), "ah-b2-"));
  roots.push(r);
  return r;
};
let root: string;
let ctx: ToolContext;
const reg = new ToolRegistry();
const run = (name: string, input: Record<string, unknown>) => reg.execute(name, input, ctx, "auto");
const patch = (...l: string[]) => ["*** Begin Patch", ...l, "*** End Patch"].join("\n");

beforeEach(() => {
  root = mk();
  ctx = { root, bashTimeoutMs: 10_000, todos: [], readFiles: new Set(), media: {} };
});

describe("apply_patch", () => {
  test("add, update (tolerant indentation), move, delete in one call", async () => {
    writeFileSync(join(root, "a.ts"), "function f() {\n    return 1;\n}\n");
    writeFileSync(join(root, "old.txt"), "bye\n");
    await run("read_file", { path: "a.ts" });
    await run("read_file", { path: "old.txt" });
    const r = await run("apply_patch", {
      patch: patch("*** Add File: sub/n.txt", "+hello", "*** Update File: a.ts", "@@", " function f() {", "-  return 1;", "+    return 2;", " }", "*** Delete File: old.txt"),
    });
    expect(r.isError).toBeFalsy();
    expect(readFileSync(join(root, "a.ts"), "utf8")).toBe("function f() {\n    return 2;\n}\n");
    expect(readFileSync(join(root, "sub/n.txt"), "utf8")).toBe("hello\n");
    expect(existsSync(join(root, "old.txt"))).toBe(false);
    expect(r.changedFiles?.sort()).toEqual(["a.ts", "old.txt", "sub/n.txt"]);
    expect(r.content).toContain("updated a.ts");
  });

  test("move renames and edits", async () => {
    writeFileSync(join(root, "a.txt"), "one\ntwo\n");
    await run("read_file", { path: "a.txt" });
    const r = await run("apply_patch", { patch: patch("*** Update File: a.txt", "*** Move to: b.txt", "@@", "-two", "+2") });
    expect(r.isError).toBeFalsy();
    expect(existsSync(join(root, "a.txt"))).toBe(false);
    expect(readFileSync(join(root, "b.txt"), "utf8")).toBe("one\n2\n");
  });

  test("all-or-nothing: a failing hunk shows itself and candidates, writes nothing", async () => {
    writeFileSync(join(root, "a.txt"), "alpha beta\ngamma\n");
    await run("read_file", { path: "a.txt" });
    const r = await run("apply_patch", { patch: patch("*** Add File: new.txt", "+x", "*** Update File: a.txt", "@@", "-alpha gamma", "+z") });
    expect(r.isError).toBe(true);
    expect(r.content).toContain("hunk 1 of a.txt");
    expect(r.content).toContain("-alpha gamma");
    expect(r.content).toContain("Closest lines");
    expect(existsSync(join(root, "new.txt"))).toBe(false);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("alpha beta\ngamma\n");
  });

  test("confined paths; update of an unread file needs a read, add does not", async () => {
    const esc = await run("apply_patch", { patch: patch("*** Add File: ../x.txt", "+x") });
    expect(esc.isError).toBe(true);
    expect(esc.content).toContain("escapes");
    writeFileSync(join(root, "a.txt"), "one\n");
    const unread = await run("apply_patch", { patch: patch("*** Update File: a.txt", "@@", "-uno", "+1") });
    expect(unread.isError).toBe(true);
    expect(unread.content).toContain("had not been read");
    writeFileSync(join(root, "c.txt"), "c\n");
    const del = await run("apply_patch", { patch: patch("*** Delete File: c.txt") });
    expect(del.content).toContain("read c.txt before");
    const add = await run("apply_patch", { patch: patch("*** Add File: n.txt", "+ok") });
    expect(add.isError).toBeFalsy();
  });

  test("malformed envelope", async () => {
    expect((await run("apply_patch", { patch: "nope" })).content).toContain("Begin Patch");
  });
});

describe("output spill", () => {
  test("long bash output: head+tail of whole lines, full file readable by read_file and grep", async () => {
    const r = await run("bash", { command: "i=1; while [ $i -le 6000 ]; do echo line-$i-xxxxxxxx; i=$((i+1)); done" });
    expect(r.content.length).toBeLessThan(SPILL_VIEW_CHARS + 500);
    const m = r.content.match(/\[full output: (\S+) \((\d+) lines\)/);
    expect(m).not.toBeNull();
    expect(r.content).toContain("line-1-xxxxxxxx");
    expect(r.content).toContain("[exit 0]");
    expect(readFileSync(m![1]!, "utf8").length).toBeGreaterThan(MAX_OUTPUT_CHARS);
    const rd = await run("read_file", { path: m![1]!, offset: 3000, limit: 2 });
    expect(rd.content).toContain("line-3000-xxxxxxxx");
    const g = await run("grep", { pattern: "line-4242-", path: m![1]! });
    expect(g.content).toContain("line-4242-");
    // only the spill dir is readable outside the workspace
    expect((await run("read_file", { path: join(tmpdir(), "nope-outside.txt") })).isError).toBe(true);
    const dir = ctx.spill!.dir;
    expect(existsSync(dir)).toBe(true);
  });

  test("fullOutputs falls back to plain truncation", async () => {
    ctx.fullOutputs = true;
    const r = await run("bash", { command: "yes abcdefghij | head -n 6000" });
    expect(r.content).toContain("chars truncated");
    expect(ctx.spill).toBeUndefined();
  });
});

describe("read_file window", () => {
  const big = () => Array.from({ length: DEFAULT_READ_LINES + 50 }, (_, i) => `l${i + 1}`).join("\n");
  test("default window with pointer; explicit limit unchanged", async () => {
    writeFileSync(join(root, "big.txt"), big());
    const r = await run("read_file", { path: "big.txt" });
    expect(r.content).toContain(`${DEFAULT_READ_LINES}\tl${DEFAULT_READ_LINES}`);
    expect(r.content).not.toContain(`l${DEFAULT_READ_LINES + 1}\n`);
    expect(r.content).toContain(`[showing lines 1-${DEFAULT_READ_LINES} of ${DEFAULT_READ_LINES + 50}; pass offset/limit for more]`);
    const all = await run("read_file", { path: "big.txt", limit: 2000 });
    expect(all.content).toContain(`l${DEFAULT_READ_LINES + 50}`);
    expect(all.content).not.toContain("showing lines");
  });
});

describe("shell writes without git", () => {
  test("mtime walk reports files bash wrote, skipping heavy dirs", async () => {
    mkdirSync(join(root, "node_modules"));
    writeFileSync(join(root, "old.txt"), "old");
    utimesSync(join(root, "old.txt"), 1, 1);
    const r = await run("bash", { command: "echo hi > made.txt; mkdir -p d; echo x > d/y.txt; echo z > node_modules/z.txt" });
    expect(r.changedFiles?.sort()).toEqual(["d/y.txt", "made.txt"]);
  });
});

describe("todos survive compaction", () => {
  test("rebuilt context carries the todo list", async () => {
    const mock = new MockProvider({
      script: [{ toolCalls: [{ name: "todo_write", input: { todos: [{ content: "ship the thing", status: "in_progress" }] } }] }, { text: "notes" }, { text: "Done." }],
    });
    let calls = 0;
    let last = "";
    const provider: Provider = Object.assign(Object.create(Object.getPrototypeOf(mock)), mock, {
      stream(req: Parameters<Provider["stream"]>[0]) {
        if (++calls === 2) throw new ProviderError("context length exceeded", "mock", 400, false, "context_overflow");
        last = JSON.stringify(req.messages);
        return mock.stream(req);
      },
    });
    const agent = new Agent({ provider, model: "scripted", system: "sys", tools: reg, toolContext: ctx, mode: "auto", maxTurns: 10, maxTokens: 1000, evidenceGate: false });
    await agent.run("plan");
    expect(last).toContain("[~] ship the thing");
  });
});
