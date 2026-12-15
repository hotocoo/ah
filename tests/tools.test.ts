import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ToolRegistry } from "../src/tools/index.ts";
import { isPrivateHost } from "../src/tools/misc.ts";
import { validate } from "../src/tools/schema.ts";
import { detectTestCommand, isDangerousCommand, missingCommandHint } from "../src/tools/shell.ts";
import { applyEdit } from "../src/tools/fs.ts";
import { confine, type ToolContext } from "../src/tools/types.ts";

const roots: string[] = [];
const mkRoot = () => {
  const r = mkdtempSync(join(tmpdir(), "ah-tools-"));
  roots.push(r);
  return r;
};
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

let root: string;
let ctx: ToolContext;
const reg = new ToolRegistry();
const run = (name: string, input: Record<string, unknown>, mode: "auto" | "ask" | "read-only" = "auto", approve?: () => Promise<boolean>) =>
  reg.execute(name, input, ctx, mode, approve);

beforeEach(() => {
  root = mkRoot();
  ctx = { root, bashTimeoutMs: 10_000, todos: [], readFiles: new Set(), media: {} };
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "a.ts"), "export function add(a: number, b: number) {\n  return a - b;\n}\n");
});

describe("path confinement", () => {
  test("rejects traversal and absolute escapes", () => {
    expect(() => confine(root, "../x")).toThrow(/escapes/);
    expect(() => confine(root, "/etc/passwd")).toThrow(/escapes/);
    expect(confine(root, "src/a.ts")).toBe(join(root, "src", "a.ts"));
  });

  test("an absolute path that rebuilt the root wrong resolves to the file inside it", () => {
    // The model dropped the root's last segment (".../task/1/src/a.ts" written as ".../task/src/a.ts").
    expect(confine(root, join(dirname(root), "src", "a.ts"))).toBe(join(root, "src", "a.ts"));
    expect(confine(root, "/elsewhere/project/src/a.ts")).toBe(join(root, "src", "a.ts"));
    expect(() => confine(root, join(dirname(root), "nodir", "missing.ts"))).toThrow(/relative to the workspace root .*"nodir\/missing.ts" does not exist there either/);
    // A new file one level up from the root, in a directory the root has: placed in the root.
    expect(confine(root, join(dirname(root), "src", "new.ts"))).toBe(join(root, "src", "new.ts"));
    expect(() => confine(root, join(dirname(root), "nodir", "new.ts"))).toThrow(/escapes/);
    expect(() => confine(root, dirname(root))).toThrow(/above the workspace; the workspace root is .*use "\."/);
  });

  test("read_file on a directory returns its listing", async () => {
    const r = await run("read_file", { path: "src" });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("a.ts");
  });

  test("bash reports the files it wrote in a git workspace", async () => {
    const g = mkRoot();
    const ctx2 = { root: g, bashTimeoutMs: 10_000, todos: [], readFiles: new Set<string>(), media: {} };
    const reg2 = new ToolRegistry();
    await reg2.execute("bash", { command: "git init -q && echo old > kept.txt && git add -A && git -c user.email=a@b -c user.name=a commit -qm i" }, ctx2, "auto");
    const r = await reg2.execute("bash", { command: "cat > new.ts << 'EOF'\nexport {};\nEOF\necho more >> kept.txt" }, ctx2, "auto");
    expect(r.changedFiles?.sort()).toEqual(["kept.txt", "new.ts"]);
    const none = await reg2.execute("bash", { command: "cat new.ts" }, ctx2, "auto");
    expect(none.changedFiles).toBeUndefined();
  });

  test("run_tests filters in the runner's syntax", async () => {
    const { withFilter } = await import("../src/tools/shell.ts");
    expect(withFilter("go test ./...", "Stack")).toBe('go test ./... -run "Stack"');
    expect(withFilter("python3 -m pytest -q", "dur")).toBe('python3 -m pytest -q -k "dur"');
    expect(withFilter("bun test", "lru")).toBe('bun test "lru"');
    expect(withFilter("cargo test", "top")).toBe('cargo test "top"');
  });

  test("a recursive delete of the workspace root needs approval, even in auto mode", async () => {
    const { deletesRoot } = await import("../src/tools/shell.ts");
    const r = "/tmp/t/task";
    expect(deletesRoot("rm -rf /tmp/t/task", r)).toBe(true);
    expect(deletesRoot("cd x && rm -rf . && mkdir y", r)).toBe(true);
    expect(deletesRoot("rm -rf ..", r)).toBe(true);
    expect(deletesRoot("rm -rf build node_modules", r)).toBe(false);
    expect(deletesRoot("rm -f .", r)).toBe(false);
    expect(deletesRoot("echo rm -rf .", r)).toBe(false);
    const denied = await reg.execute("bash", { command: "rm -rf ." }, ctx, "auto", async () => false);
    expect(denied.denied).toBe(true);
    expect(readFileSync(join(root, "src", "a.ts"), "utf8")).toContain("add");
  });

  test("bash reads a timeout under 1000 as seconds", async () => {
    const r = await run("bash", { command: "echo ok", timeout_ms: 30 });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("ok");
  });

  test("rejects symlinks pointing outside the root", () => {
    const outside = mkRoot();
    symlinkSync(outside, join(root, "link"));
    expect(() => confine(root, "link/file.txt")).toThrow(/symlink/);
  });
});

describe("file tools", () => {
  test("read_file numbers lines and records the read", async () => {
    const r = await run("read_file", { path: "src/a.ts" });
    expect(r.isError).toBeFalsy();
    expect(r.content.split("\n")[1]).toBe("2\t  return a - b;");
    expect(ctx.readFiles.has(join(root, "src", "a.ts"))).toBe(true);
  });

  test("edit_file on an unread file needs a prior read unless old_string matches exactly once", async () => {
    // Not an exact match (would need the tolerant matcher): the model has not seen the real text.
    const r = await run("edit_file", { path: "src/a.ts", old_string: "  return a-b;", new_string: "a + b" });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/does not match src\/a.ts exactly.*Nothing was changed/s);
    // The refusal carries the file (numbered like read_file) and counts as a read, saving a turn.
    expect(r.content).toMatch(/\n1\t/);
    expect(ctx.readFiles.has(join(root, "src", "a.ts"))).toBe(true);
    ctx.readFiles.delete(join(root, "src", "a.ts"));
    // Exact, unique text (e.g. copied from grep output) is grounded in the file: applied, file counts as read.
    writeFileSync(join(root, "g.ts"), "export const greet = getUserName;\n");
    const ok = await run("edit_file", { path: "g.ts", old_string: "getUserName", new_string: "getDisplayName" });
    expect(ok.isError).toBeFalsy();
    expect(readFileSync(join(root, "g.ts"), "utf8")).toBe("export const greet = getDisplayName;\n");
    expect(ctx.readFiles.has(join(root, "g.ts"))).toBe(true);
  });

  test("a missing path names files with the same name elsewhere", async () => {
    mkdirSync(join(root, "lib"), { recursive: true });
    writeFileSync(join(root, "lib", "paginate.test.ts"), "x\n");
    const r = await run("read_file", { path: "src/paginate.test.ts" });
    expect(r.isError).toBe(true);
    expect(r.content).toContain("Similar paths: lib/paginate.test.ts");
    const d = await run("list_dir", { path: "nope" });
    expect(d.content).toMatch(/directory not found: nope\. Nothing with that name/);
  });

  test("command not found names an installed stand-in", () => {
    expect(missingCommandHint("sh: definitely-not-a-cmd: command not found")).toBe("\n[`definitely-not-a-cmd` is not installed]");
    expect(missingCommandHint("zsh: command not found: definitely-not-a-cmd")).toContain("definitely-not-a-cmd");
    expect(missingCommandHint("all good")).toBe("");
  });

  test("edit_file replaces a unique match and reports changed files", async () => {
    await run("read_file", { path: "src/a.ts" });
    const r = await run("edit_file", { path: "src/a.ts", old_string: "a - b", new_string: "a + b" });
    expect(r.isError).toBeFalsy();
    expect(r.changedFiles).toEqual(["src/a.ts"]);
    expect(readFileSync(join(root, "src", "a.ts"), "utf8")).toContain("a + b");
  });

  test("applyEdit rejects ambiguous and missing matches", () => {
    expect(() => applyEdit("x x", "x", "y", false)).toThrow(/2 times/);
    expect(applyEdit("x x", "x", "y", true)).toBe("y y");
    expect(() => applyEdit("abc", "zzz", "y", false)).toThrow(/not found/);
    expect(applyEdit("a$b", "$", "$&", false)).toBe("a$&b"); // no regex replacement patterns
  });

  test("multi_edit is atomic", async () => {
    await run("read_file", { path: "src/a.ts" });
    const r = await run("multi_edit", {
      path: "src/a.ts",
      edits: [
        { old_string: "a - b", new_string: "a + b" },
        { old_string: "does-not-exist", new_string: "x" },
      ],
    });
    expect(r.isError).toBe(true);
    expect(readFileSync(join(root, "src", "a.ts"), "utf8")).toContain("a - b");
  });

  test("write_file creates dirs; refuses to clobber unread files", async () => {
    expect((await run("write_file", { path: "new/dir/b.ts", content: "x" })).isError).toBeFalsy();
    const r = await run("write_file", { path: "src/a.ts", content: "clobber" });
    expect(r.isError).toBe(true);
  });

  test("list_dir, glob, grep", async () => {
    writeFileSync(join(root, "src", "b.py"), "def sub(a, b):\n    return a - b\n");
    mkdirSync(join(root, "node_modules"));
    writeFileSync(join(root, "node_modules", "junk.ts"), "a - b");
    expect((await run("list_dir", {})).content).toContain("src/");
    expect((await run("list_dir", {})).content).not.toContain("node_modules");
    expect((await run("glob", { pattern: "**/*.py" })).content).toBe("src/b.py");
    const g = await run("grep", { pattern: "a - b" });
    expect(g.content).toContain("src/a.ts:2:");
    expect(g.content).toContain("src/b.py:2:");
    expect(g.content).not.toContain("node_modules");
  });

  test("graph outlines declarations, and finds a symbol's definition, callers and calls", async () => {
    const map = (await run("graph", {})).content;
    expect(map).toContain("src/a.ts (4 lines)");
    expect(map).toContain("1: function add");
    writeFileSync(join(root, "src", "c.ts"), "import { add } from './a';\nexport class Calc {\n  total(xs: number[]) {\n    return xs.reduce((s, x) => add(s, x), 0);\n  }\n}\nexport function sum3(a: number) {\n  const t = new Calc();\n  return t.total([a, a, a]);\n}\n");
    const add = (await run("graph", { symbol: "add" })).content;
    expect(add).toContain("src/a.ts:1 function add");
    expect(add).toContain("src/c.ts:4 in method total");
    const total = (await run("graph", { symbol: "total" })).content;
    expect(total).toContain("src/c.ts:3 method total (lines 3-6)");
    expect(total).toContain("src/c.ts:9 in function sum3");
    expect(total).toContain("calls: add");
    // Call statements in Python and semicolon-less JS are references, not declarations.
    writeFileSync(join(root, "src", "d.py"), "def main():\n    helper(1)\n\ndef helper(n):\n    return n\n");
    writeFileSync(join(root, "src", "e.js"), "export function go() {\n  helper(2)\n}\n");
    const helper = (await run("graph", { symbol: "helper" })).content;
    expect(helper).toContain("src/d.py:4 def helper");
    expect(helper).toContain("src/d.py:2 in def main");
    expect(helper).toContain("src/e.js:2 in function go");
    expect(helper).not.toContain("method helper");
  });
});

describe("shell + permissions", () => {
  test("bash captures output and exit code", async () => {
    const ok = await run("bash", { command: "echo hi && echo err >&2" });
    expect(ok.content).toContain("hi");
    expect(ok.content).toContain("[stderr]\nerr");
    expect(ok.content).toContain("[exit 0]");
    const bad = await run("bash", { command: "exit 3" });
    expect(bad.isError).toBe(true);
    expect(bad.content).toContain("[exit 3]");
  });

  test("bash times out", async () => {
    const r = await run("bash", { command: "sleep 5", timeout_ms: 1000 });
    expect(r.content).toContain("[timed out]");
  });

  test("dangerous commands need approval even in auto mode", async () => {
    expect(isDangerousCommand("rm -rf /")).toBe(true);
    expect(isDangerousCommand("git push origin main --force")).toBe(true);
    expect(isDangerousCommand("rm -rf dist")).toBe(false);
    const r = await run("bash", { command: "sudo ls" }, "auto");
    expect(r.denied).toBe(true);
  });

  test("ask mode consults approver for writes only", async () => {
    let asked = 0;
    const approve = async () => {
      asked++;
      return false;
    };
    await run("read_file", { path: "src/a.ts" }, "ask", approve);
    expect(asked).toBe(0);
    const w = await run("write_file", { path: "z.txt", content: "z" }, "ask", approve);
    expect(asked).toBe(1);
    expect(w.denied).toBe(true);
  });

  test("read-only mode hides and blocks write tools", async () => {
    expect(reg.specs("read-only").map((s) => s.name)).not.toContain("bash");
    const r = await run("bash", { command: "echo" }, "read-only");
    expect(r.denied).toBe(true);
  });

  test("unknown tools and schema violations return errors instead of throwing", async () => {
    expect((await run("nope", {})).content).toMatch(/unknown tool/);
    const r = await run("read_file", { path: 5 });
    expect(r.isError).toBe(true);
    expect(r.content).toContain("input.path: expected string");
  });

  test("detectTestCommand", () => {
    const r = mkRoot();
    expect(detectTestCommand(r)).toBeNull();
    writeFileSync(join(r, "Cargo.toml"), "");
    expect(detectTestCommand(r)).toBe("cargo test");
    writeFileSync(join(r, "package.json"), JSON.stringify({ scripts: { test: "vitest" } }));
    writeFileSync(join(r, "pnpm-lock.yaml"), "");
    expect(detectTestCommand(r)).toBe("pnpm test");
  });

  test("todo_write replaces the list", async () => {
    const r = await run("todo_write", { todos: [{ content: "a", status: "in_progress" }, { content: "b", status: "pending" }] });
    expect(r.content).toBe("[~] a\n[ ] b");
    expect(ctx.todos).toHaveLength(2);
  });
});

describe("validation + ssrf", () => {
  test("validate", () => {
    const s = { type: "object", properties: { n: { type: "integer", minimum: 1 }, e: { enum: ["a"] } }, required: ["n"], additionalProperties: false };
    expect(validate(s, { n: 2 })).toEqual([]);
    expect(validate(s, {})).toEqual(["input.n: required"]);
    expect(validate(s, { n: 0, e: "b", x: 1 })).toHaveLength(3);
  });

  test("isPrivateHost", () => {
    for (const h of ["localhost", "127.0.0.1", "10.1.2.3", "192.168.0.1", "172.20.0.1", "169.254.169.254", "[::1]"]) expect(isPrivateHost(h)).toBe(true);
    for (const h of ["example.com", "8.8.8.8", "172.32.0.1"]) expect(isPrivateHost(h)).toBe(false);
  });
});

describe("tolerant edits", () => {
  test("matches despite wrong indentation and re-indents the replacement", async () => {
    const { applyEditTolerant } = await import("../src/tools/edit-match.ts");
    const file = "function f() {\n  if (x) {\n    return a - b;\n  }\n}\n";
    const r = applyEditTolerant(file, "\tif (x) {\n\t  return a - b;", "\tif (x) {\n\t  return a + b;", false);
    expect(r.strategy).toBe("whitespace");
    expect(r.text).toBe("function f() {\n  if (x) {\n    return a + b;\n  }\n}\n");
  });

  test("exact match preferred; CRLF preserved; ambiguity and misses reported with hints", async () => {
    const { applyEditTolerant } = await import("../src/tools/edit-match.ts");
    expect(applyEditTolerant("a\r\nb\r\n", "b", "c", false)).toEqual({ text: "a\r\nc\r\n", strategy: "exact" });
    expect(() => applyEditTolerant("  x;\n  x;\n", "    x;", "y;", false)).toThrow(/2 places/);
    expect(() => applyEditTolerant("  const start = page * size;\n", "const begin = p * s;", "z", false)).toThrow(/not found/);
    try {
      applyEditTolerant("line one\n  const start = page * size;\n", "const start = pages * sizes", "z", false);
    } catch (e) {
      expect((e as Error).message).toContain('2: "  const start = page * size;"');
    }
  });

  test("edit_file reports the tolerant match", async () => {
    writeFileSync(join(root, "p.ts"), "export function p() {\n  const start = page * size;\n}\n");
    await run("read_file", { path: "p.ts" });
    const r = await run("edit_file", { path: "p.ts", old_string: "    const start = page * size;", new_string: "    const start = (page - 1) * size;" });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("ignoring indentation");
    expect(readFileSync(join(root, "p.ts"), "utf8")).toContain("\n  const start = (page - 1) * size;\n");
  });

  // Seen in MiMo-9B bench telemetry: old_string copied with read_file's "N\t" prefixes or a stray ">" quote marker.
  test("strips copied line-number prefixes and quote markers from old_string", async () => {
    const { applyEditTolerant } = await import("../src/tools/edit-match.ts");
    const file = "// Stack is a LIFO stack.\ntype Stack[T any] struct {\n}\n";
    expect(applyEditTolerant(file, ">>> type Stack[T any] struct {", "type Stack[T any] struct {\n\titems []T", false).text).toContain("struct {\n\titems []T\n}");
    const numbered = applyEditTolerant(file, "2\ttype Stack[T any] struct {\n3\t}", "2\ttype Stack[T any] struct{}", false);
    expect(numbered.text).toBe("// Stack is a LIFO stack.\ntype Stack[T any] struct{}\n");
    expect(numbered.strategy).toBe("prefix");
  });

  test("says when the edit already looks applied", async () => {
    const { applyEditTolerant } = await import("../src/tools/edit-match.ts");
    expect(() => applyEditTolerant("const start = (page - 1) * size;\n", "const start = page * size;", "const start = (page - 1) * size;", false)).toThrow(/already contains new_string/);
  });
});

describe("path recovery", () => {
  test("a path repeating the workspace's own trailing dirs resolves inside it", () => {
    const ws = join(root, "work", "go-feature-stack", "1");
    mkdirSync(ws, { recursive: true });
    expect(confine(ws, "work/go-feature-stack/1/stack.go")).toBe(join(ws, "stack.go"));
    expect(confine(ws, "1/stack.go")).toBe(join(ws, "stack.go"));
    // A real directory of that name wins.
    mkdirSync(join(ws, "1"));
    expect(confine(ws, "1/stack.go")).toBe(join(ws, "1", "stack.go"));
  });
});

describe("process hygiene", () => {
  test("timeout kills grandchildren that hold the pipe open", async () => {
    const t0 = performance.now();
    // The backgrounded sleep inherits stdout; killing only sh would hang the read.
    const r = await run("bash", { command: "(sleep 30; echo late) & sleep 30", timeout_ms: 1000 });
    expect(r.content).toContain("[timed out]");
    expect(performance.now() - t0).toBeLessThan(5000);
  });

  test("secret-looking environment variables are not visible to commands", async () => {
    process.env.AH_TEST_API_KEY = "sk-should-not-leak";
    process.env.AH_TEST_PLAIN = "visible";
    const r = await run("bash", { command: "env" });
    expect(r.content).not.toContain("sk-should-not-leak");
    expect(r.content).toContain("AH_TEST_PLAIN=visible");
    delete process.env.AH_TEST_API_KEY;
    delete process.env.AH_TEST_PLAIN;
  });
});

describe("workspace-only shell", () => {
  test.if(process.platform === "darwin")("sandboxed shell writes inside the workspace and tmp, not elsewhere in home", async () => {
    const { shellPrefix } = await import("../src/tools/sandbox.ts");
    const { exec } = await import("../src/tools/shell.ts");
    const { homedir } = await import("node:os");
    const ws = mkdtempSync(join(homedir(), ".ah-sbx-ws-"));
    const outside = join(homedir(), `.ah-sbx-outside-${process.pid}`);
    try {
      const prefix = shellPrefix(ws);
      expect(prefix?.[0]).toBe("sandbox-exec");
      const ok = await exec("echo hi > inside.txt && echo t > \"${TMPDIR:-/tmp}/ah-sbx-$$\" && cat inside.txt", { root: ws, shellPrefix: prefix }, 10_000);
      expect(ok.code).toBe(0);
      expect(ok.stdout.trim()).toBe("hi");
      const bad = await exec(`echo x > ${JSON.stringify(outside)}`, { root: ws, shellPrefix: prefix }, 10_000);
      expect(bad.code).not.toBe(0);
      expect(bad.stderr).toMatch(/not permitted/);
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(outside, { force: true });
    }
  });
});

describe("python test command", () => {
  test("uses an interpreter that exists on PATH", async () => {
    const { detectTestCommand, pythonBin } = await import("../src/tools/shell.ts");
    const d = mkdtempSync(join(tmpdir(), "ah-py-"));
    writeFileSync(join(d, "test_x.py"), "def test_x():\n    assert True\n");
    const cmd = detectTestCommand(d)!;
    expect(cmd).toBe(`${pythonBin()} -m pytest -q`);
    expect(Bun.which(cmd.split(" ")[0]!)).not.toBeNull();
    rmSync(d, { recursive: true, force: true });
  });
});

test("read_file answers a repeat read of unchanged lines with a pointer, not the content", async () => {
  const first = await run("read_file", { path: "src/a.ts" });
  expect(first.content).toContain("return a - b");
  const again = await run("read_file", { path: "src/a.ts" });
  expect(again.content).toContain("unchanged since your read_file");
  expect((await run("read_file", { path: "src/a.ts", offset: 2 })).content).toContain("return a - b"); // other range
  writeFileSync(join(root, "src", "a.ts"), "export const x = 1;\n");
  expect((await run("read_file", { path: "src/a.ts" })).content).toContain("export const x");
  ctx.readCache?.clear(); // what compaction does
  expect((await run("read_file", { path: "src/a.ts" })).content).toContain("export const x");
});

test("directory lookups above the root show the root and say so", async () => {
  for (const [name, input] of [["list_dir", {}], ["glob", { pattern: "**/*.ts" }], ["grep", { pattern: "add" }]] as const) {
    const r = await run(name, { ...input, path: dirname(root) });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("is above the workspace; showing the workspace root");
    expect(r.content).toContain("a.ts");
  }
  expect((await run("list_dir", { path: ".." })).content).toContain("showing the workspace root");
  expect((await run("read_file", { path: dirname(root) })).isError).toBe(true); // not a lookup
});

test("a multi-line edit miss names the first differing line and shows the real block", async () => {
  await run("read_file", { path: "src/a.ts" });
  const r = await run("edit_file", { path: "src/a.ts", old_string: "export function add(a: number, b: number) {\n  return a + b;\n}", new_string: "x" });
  expect(r.isError).toBe(true);
  expect(r.content).toContain("Its first line matches file line 1, then line 2 differs");
  expect(r.content).toMatch(/file line 2 is " +return a - b;"/);
  expect(r.content).toMatch(/1\texport function add\(a: number, b: number\) \{\n2\t +return a - b;\n3\t\}/);
});

test("a repeat read long after the first returns the content again", async () => {
  writeFileSync(join(root, "b.ts"), "export const b = 2;\n");
  await run("read_file", { path: "src/a.ts" });
  for (let i = 0; i < 3; i++) await run("read_file", { path: "b.ts", offset: i + 1 }); // other reads in between
  expect((await run("read_file", { path: "src/a.ts" })).content).toContain("return a - b");
});

describe("bash state, jobs, container mode", () => {
  test("cwd and exported vars persist; secrets and PWD do not", async () => {
    mkdirSync(join(root, "sub"));
    await run("bash", { command: "cd sub; export FOO=bar; export MY_TOKEN=x" });
    const r = await run("bash", { command: "pwd; echo $FOO; echo [$MY_TOKEN]" });
    expect(r.content).toContain("/sub");
    expect(r.content).toContain("bar");
    expect(r.content).toContain("[]");
    expect(ctx.shell!.env.PWD).toBeUndefined();
    await run("bash", { command: "unset FOO; cd /" });
    expect(ctx.shell!.env.FOO).toBeUndefined();
    expect(ctx.shell!.cwd).toBe(root); // / is outside root: reset
  });

  test("exit status kept and state saved on exit N", async () => {
    const r = await run("bash", { command: "export Z=1; exit 4" });
    expect(r.content).toContain("[exit 4]");
    expect(ctx.shell!.env.Z).toBe("1");
  });

  test("timeout keeps partial output and hints", async () => {
    const r = await run("bash", { command: "echo partial; sleep 5", timeout_ms: 1000 });
    expect(r.content).toContain("partial");
    expect(r.content).toContain("[timed out after 1s; long commands: background: true, then bash_output]");
  });

  test("background job: start, poll, kill", async () => {
    const s = await run("bash", { command: "echo up; sleep 30", background: true });
    expect(s.content).toContain("up");
    expect(s.content).toContain("[running]");
    const id = s.content.match(/job\d+/)![0];
    expect((await run("bash_output", { id })).content).toContain("[running]");
    expect((await run("bash_kill", { id })).content).toContain("killed");
    expect((await run("bash_output", { id })).content).toContain("[exited");
    expect((await run("bash_output", { id: "nope" })).isError).toBe(true);
  });

  test("container mode relaxes sudo/reset/halt but not rm -rf / or mkfs", () => {
    const prev = process.env.AH_CONTAINER;
    try {
      process.env.AH_CONTAINER = "0";
      expect(isDangerousCommand("sudo ls")).toBe(true);
      expect(isDangerousCommand("git reset --hard")).toBe(true);
      expect(isDangerousCommand("ls; reboot")).toBe(true);
      expect(isDangerousCommand("grep halt file.c")).toBe(false);
      process.env.AH_CONTAINER = "1";
      expect(isDangerousCommand("sudo ls")).toBe(false);
      expect(isDangerousCommand("git reset --hard")).toBe(false);
      expect(isDangerousCommand("sudo shutdown now")).toBe(false);
      expect(isDangerousCommand("rm -rf /")).toBe(true);
      expect(isDangerousCommand("mkfs.ext4 /dev/sda")).toBe(true);
      expect(isDangerousCommand("rm -rf .", root)).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.AH_CONTAINER;
      else process.env.AH_CONTAINER = prev;
    }
  });

  test("--feature parsing", async () => {
    const { parseFeatures } = await import("../src/cli/main.ts");
    expect(parseFeatures(["memory=false", "dream=true"])).toEqual({ memory: false, dream: true });
    expect(() => parseFeatures(["bogus=true"])).toThrow(/unknown key "bogus"; keys: contextSizing/);
    expect(() => parseFeatures(["memory=1"])).toThrow(/true or false/);
  });

  test("ctx.testCommand overrides detection in run_tests", async () => {
    ctx.testCommand = "echo custom-tests";
    expect((await run("run_tests", {})).content).toContain("custom-tests");
  });
});

describe("hidden paths", () => {
  test("a hidden path that contains the workspace is dropped; others kept", async () => {
    const { hiddenRoots } = await import("../src/tools/sandbox.ts");
    const base = mkdtempSync(join(tmpdir(), "ah-hid-"));
    const ws = join(base, "ws");
    const other = join(base, "answers");
    mkdirSync(ws);
    mkdirSync(other);
    try {
      const got = hiddenRoots(ws, [base, other, "/"]);
      expect(got).toEqual([realpathSync(other)]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test.if(process.platform === "darwin")("sandboxed shell cannot read a hidden directory", async () => {
    const { shellPrefix } = await import("../src/tools/sandbox.ts");
    const { exec } = await import("../src/tools/shell.ts");
    const base = mkdtempSync(join(tmpdir(), "ah-hid-"));
    const ws = join(base, "ws");
    const secret = join(base, "answers");
    mkdirSync(ws);
    mkdirSync(secret);
    writeFileSync(join(secret, "key.txt"), "the answer");
    try {
      const prefix = shellPrefix(ws, [], "sandbox-exec", [secret]);
      const r = await exec(`cat ${JSON.stringify(join(secret, "key.txt"))}; ls ${JSON.stringify(secret)}`, { root: ws, shellPrefix: prefix }, 10_000);
      expect(r.stdout).not.toContain("the answer");
      expect(r.stdout).not.toContain("key.txt");
      const own = await exec("echo ok > f && cat f", { root: ws, shellPrefix: prefix }, 10_000);
      expect(own.stdout.trim()).toBe("ok");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
