import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative, resolve, sep } from "node:path";
import { IGNORED_DIRS } from "./fs.ts";
import { spillOutput } from "./spill.ts";
import { MAX_OUTPUT_CHARS, num, str, ToolError, truncate, type Tool, type ToolContext } from "./types.ts";

// Commands that are never run without explicit approval, even in auto mode.
const DANGEROUS = [
  /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\s+(\/|~|\$HOME|\*)(\s|$)/i,
  /\bmkfs\b/,
  /\bdd\s+.*of=\/dev\//,
  /:\(\)\s*\{\s*:\|:&\s*\};:/, // fork bomb
  /\bgit\s+push\s+.*--force\b/,
  /\bchmod\s+-R\s+777\s+\//,
  /curl[^|]*\|\s*(sudo\s+)?(ba|z)?sh\b/,
];
// Approval-worthy on a host; in a container the container is the sandbox, so skipped there.
const HOST_ONLY_DANGEROUS = [
  /\bgit\s+reset\s+--hard\b/,
  // Command word only (segment start, or after sudo), not `grep halt file.c`.
  /(^|[;&|\n])\s*(sudo\s+)?(shutdown|reboot|halt)\b/,
  /\bsudo\b/,
];
// AH_CONTAINER=1 forces container mode, =0 forces host mode; otherwise /.dockerenv decides.
export const inContainer = (): boolean => (process.env.AH_CONTAINER !== undefined ? process.env.AH_CONTAINER === "1" : existsSync("/.dockerenv"));

export const isDangerousCommand = (cmd: string, root?: string): boolean =>
  DANGEROUS.some((r) => r.test(cmd)) || (!inContainer() && HOST_ONLY_DANGEROUS.some((r) => r.test(cmd))) || (root !== undefined && deletesRoot(cmd, root));

// A recursive delete whose target is the workspace root or one of its ancestors (`rm -rf .`,
// `rm -rf /abs/root`, `rm -rf ..`): it would destroy the whole workspace. Found when a small model
// ran `rm -rf <root>` mid-task and then wrote files into nothing.
export function deletesRoot(cmd: string, root: string): boolean {
  const abs = resolve(root);
  for (const seg of cmd.split(/&&|\|\||[;|\n]/)) {
    const words = seg.trim().split(/\s+/).filter((w) => !/^[A-Z_][A-Z0-9_]*=/.test(w));
    // rm must be the program (optionally after sudo/command/xargs), not an argument to echo.
    const at = words.findIndex((w, i) => (w === "rm" || w.endsWith("/rm")) && (i === 0 || ["sudo", "command", "xargs", "exec"].includes(words[i - 1]!)));
    if (at < 0 || !words.slice(at + 1).some((w) => /^-[a-z]*r/i.test(w) || w === "--recursive")) continue;
    for (const w of words.slice(at + 1)) {
      if (w.startsWith("-")) continue;
      const target = resolve(abs, w.replace(/^["']|["']$/g, "").replace(/\/+$/, "") || "/");
      if (abs === target || abs.startsWith(`${target}${sep}`)) return true;
    }
  }
  return false;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
  durationMs: number;
}

// Environment for model-run commands: the user's environment minus anything that looks
// like a credential, so a model cannot read API keys or tokens with `env`.
const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL|AUTH|COOKIE|SESSION)/i;

export function scrubbedEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  // SSH_AUTH_SOCK is a socket path (agent access without exposing keys), not a secret.
  for (const [k, v] of Object.entries(env)) if (v !== undefined && (!SECRET_NAME.test(k) || k === "SSH_AUTH_SOCK")) out[k] = v;
  return out;
}

// All descendants of a process (children first), via pgrep.
function descendants(pid: number): number[] {
  const r = Bun.spawnSync(["pgrep", "-P", String(pid)], { stdout: "pipe", stderr: "ignore" });
  const kids = r.stdout.toString().trim().split("\n").filter(Boolean).map(Number);
  return kids.flatMap((k) => [...descendants(k), k]);
}

// Kills a process and everything it started. Killing only the shell leaves
// grandchildren (npx -> node -> workers) holding the output pipes open.
export function killTree(pid: number): void {
  for (const p of [...descendants(pid), pid]) {
    try {
      process.kill(p, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

// Reads a stream into a string until it ends or `stop` resolves.
async function drain(stream: ReadableStream<Uint8Array>, stop: Promise<void>): Promise<string> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let out = "";
  let stopped = false;
  void stop.then(() => {
    stopped = true;
    void reader.cancel().catch(() => {});
  });
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done || stopped) break;
      out += dec.decode(value, { stream: true });
    }
  } catch {
    /* cancelled */
  }
  return out;
}

type ShellCtx = Pick<ToolContext, "root" | "signal" | "env" | "shellPrefix">;
const spawnEnv = (ctx: ShellCtx) => ({ ...scrubbedEnv(process.env), ...ctx.env, CI: "1", NO_COLOR: "1", TERM: "dumb" });
const spawnShell = (command: string, ctx: ShellCtx) =>
  Bun.spawn(ctx.shellPrefix ? [...ctx.shellPrefix, "sh", "-c", command] : ["sh", "-c", command], { cwd: ctx.root, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: spawnEnv(ctx) });

export async function exec(command: string, ctx: ShellCtx, timeoutMs: number): Promise<ExecResult> {
  const start = performance.now();
  const proc = spawnShell(command, ctx);
  let timedOut = false;
  let release!: () => void;
  // After a kill, give pipes a moment to flush, then stop waiting on them.
  const killed = new Promise<void>((r) => (release = r));
  const kill = () => {
    killTree(proc.pid);
    setTimeout(release, 1000);
  };
  const timer = setTimeout(() => {
    timedOut = true;
    kill();
  }, timeoutMs);
  const onAbort = () => kill();
  ctx.signal?.addEventListener("abort", onAbort);
  const exited = proc.exited.then(() => undefined);
  const [stdout, stderr] = await Promise.all([drain(proc.stdout, killed), drain(proc.stderr, killed)]);
  const code = await Promise.race([proc.exited, killed.then(() => null)]);
  clearTimeout(timer);
  release();
  void exited;
  ctx.signal?.removeEventListener("abort", onAbort);
  return { stdout, stderr, code: timedOut ? null : code, timedOut, durationMs: performance.now() - start };
}

export const formatExec = (r: ExecResult, ctx?: ToolContext) => {
  const parts = [];
  if (r.stdout) parts.push(r.stdout.trimEnd());
  if (r.stderr) parts.push(`[stderr]\n${r.stderr.trimEnd()}`);
  parts.push(r.timedOut ? "[timed out]" : `[exit ${r.code}]`);
  const text = parts.join("\n");
  return ctx ? spillOutput(ctx, text) : truncate(text);
};

const shq = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
// Never persisted between bash calls: shell-managed, or secrets.
const VOLATILE_ENV = new Set(["PWD", "OLDPWD", "SHLVL", "_"]);
const BG_FIRST_OUTPUT_MS = 2000; // how long a background start waits for first output
const MAX_JOB_BUFFER = MAX_OUTPUT_CHARS * 4; // per-job output kept; oldest dropped beyond it
const SECONDS_BELOW_MS = 1000; // timeout_ms below this is read as seconds (small models)

const within = (dir: string, base: string) => {
  const r = relative(base, dir);
  return r === "" || (!r.startsWith("..") && !r.startsWith(sep));
};
const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

// Per-call `sh -c` stays; cwd and exported vars carry over by cd-ing to the saved cwd and
// dumping `pwd` + `env` to a temp file from an EXIT trap (so `exit N` and failures still save,
// and stdout stays clean). shortcut: env values with newlines are not persisted.
function wrapWithState(command: string, cwd: string, stateFile: string): string {
  return `cd ${shq(cwd)} || exit 1\ntrap "{ pwd; env; } >${shq(stateFile)} 2>/dev/null" EXIT\n${command}`;
}

function saveState(ctx: ToolContext, stateFile: string, before: Record<string, string>): void {
  const st = ctx.shell!;
  let raw: string;
  try {
    raw = readFileSync(stateFile, "utf8");
  } catch {
    return; // sandboxed write refused or shell killed: keep the old state
  } finally {
    rmSync(stateFile, { force: true });
  }
  const [cwd, ...lines] = raw.split("\n");
  // Only inside the workspace or a temp dir; anywhere else resets to root.
  if (cwd && existsSync(cwd)) {
    const d = real(cwd);
    st.cwd = within(d, real(ctx.root)) || within(d, real(tmpdir())) ? cwd : ctx.root;
  }
  const seen = new Set<string>();
  for (const line of lines) {
    const eq = line.indexOf("=");
    const k = line.slice(0, eq);
    if (eq <= 0 || !/^[A-Za-z_]\w*$/.test(k)) continue; // continuation line of a multi-line value
    seen.add(k);
    if (VOLATILE_ENV.has(k) || SECRET_NAME.test(k)) continue;
    const v = line.slice(eq + 1);
    if (before[k] !== v) st.env[k] = v;
  }
  for (const k of Object.keys(st.env)) if (!seen.has(k)) delete st.env[k]; // unset
}

export interface Job {
  id: string;
  command: string;
  proc: ReturnType<typeof spawnShell>;
  buf: string;
  dropped: number; // chars discarded from the front of buf
  read: number; // absolute offset already returned
  code: number | null | undefined; // undefined while running
}
const liveJobs = new Set<Job>();
export function killAllJobs(): void {
  for (const j of liveJobs) killTree(j.proc.pid);
  liveJobs.clear();
}
process.on("exit", killAllJobs);

function startJob(command: string, ctx: ToolContext): Job {
  const st = (ctx.shell ??= { cwd: ctx.root, env: {} });
  const jobs = (ctx.jobs ??= new Map());
  const proc = spawnShell(`cd ${shq(st.cwd)} || exit 1\n${command}`, { ...ctx, env: { ...ctx.env, ...st.env } });
  const job: Job = { id: `job${jobs.size + 1}`, command, proc, buf: "", dropped: 0, read: 0, code: undefined };
  jobs.set(job.id, job);
  liveJobs.add(job);
  const pump = async (stream: ReadableStream<Uint8Array>) => {
    const dec = new TextDecoder();
    try {
      for await (const chunk of stream) {
        job.buf += dec.decode(chunk, { stream: true });
        if (job.buf.length > MAX_JOB_BUFFER) {
          const cut = job.buf.length - MAX_JOB_BUFFER;
          job.buf = job.buf.slice(cut);
          job.dropped += cut;
        }
      }
    } catch {
      /* stream closed */
    }
  };
  void Promise.all([pump(proc.stdout), pump(proc.stderr)]);
  void proc.exited.then((c) => {
    job.code = c;
    liveJobs.delete(job);
  });
  return job;
}

// New output since the last read plus status.
function readJob(job: Job, ctx: ToolContext): string {
  const from = Math.max(job.read, job.dropped);
  const fresh = job.buf.slice(from - job.dropped);
  const lost = from > job.read ? `[${from - job.read} chars of earlier output dropped]\n` : "";
  job.read = job.dropped + job.buf.length;
  const status = job.code === undefined ? "[running]" : `[exited ${job.code}]`;
  return spillOutput(ctx, `${lost}${fresh.trimEnd()}`) + `\n${job.id} ${status}`;
}

const findJob = (ctx: ToolContext, input: Record<string, unknown>): Job => {
  const id = str(input, "id");
  const job = ctx.jobs?.get(id);
  if (!job) throw new ToolError(`no such job: ${id}. Jobs: ${[...(ctx.jobs?.keys() ?? [])].join(", ") || "none"}`);
  return job;
};

export const bashOutputTool: Tool = {
  readOnly: true,
  spec: {
    name: "bash_output",
    description: "Output a background bash job produced since the last read, plus whether it is still running or its exit code.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  summarize: (i) => `bash output ${i.id}`,
  async run(input, ctx) {
    return { content: readJob(findJob(ctx, input), ctx) };
  },
};

export const bashKillTool: Tool = {
  readOnly: false,
  spec: {
    name: "bash_kill",
    description: "Kill a background bash job (and everything it started).",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  summarize: (i) => `bash kill ${i.id}`,
  async run(input, ctx) {
    const job = findJob(ctx, input);
    if (job.code !== undefined) return { content: `${job.id} already exited ${job.code}` };
    killTree(job.proc.pid);
    await job.proc.exited;
    return { content: `${job.id} killed` };
  },
};

export const bashTool: Tool = {
  readOnly: false,
  spec: {
    name: "bash",
    description:
      "Run a shell command (non-interactive, no TTY). Use for builds, tests, git, package managers. The working directory (cd) and exported variables persist between calls; the first call starts in the workspace root. Output over 30k chars is cut to its head and tail; the full text is saved to a file you can read_file or grep. Commands are killed at the timeout: start servers and other long-running commands with background: true (returns a job id and the first output), then poll with bash_output and stop with bash_kill.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string" },
        // Small models often pass seconds here; values under 1000 are read as seconds.
        timeout_ms: { type: "integer", minimum: 1, maximum: 600000 },
        background: { type: "boolean" },
      },
      required: ["command"],
    },
  },
  summarize: (i) => `$ ${i.command}${i.background ? " &" : ""}`,
  async run(input, ctx) {
    const command = str(input, "command");
    if (input.background === true) {
      const job = startJob(command, ctx);
      await Promise.race([job.proc.exited, Bun.sleep(BG_FIRST_OUTPUT_MS)]);
      return { content: `started ${job.id}\n${readJob(job, ctx)}` };
    }
    const t = num(input, "timeout_ms", ctx.bashTimeoutMs);
    const ms = t < SECONDS_BELOW_MS ? t * 1000 : t;
    const st = (ctx.shell ??= { cwd: ctx.root, env: {} });
    const sctx = { ...ctx, env: { ...ctx.env, ...st.env } };
    const before = spawnEnv(sctx);
    const stateFile = join(tmpdir(), `ah-sh-${crypto.randomUUID()}`);
    const started = Date.now();
    const r = await exec(wrapWithState(command, st.cwd, stateFile), sctx, ms);
    saveState(ctx, stateFile, before);
    const changedFiles = await shellWrites(ctx, started);
    // Name the cause, so the model does not retry a write the sandbox will always refuse.
    const note = ctx.shellPrefix && /Operation not permitted/.test(r.stderr) ? "\n[workspace-only shell: writes are allowed only inside the workspace, temp dirs and tool caches]" : "";
    const hint = r.timedOut ? `\n[timed out after ${Math.round(ms / 1000)}s; long commands: background: true, then bash_output]` : "";
    return { content: formatExec(r, ctx) + hint + note + (r.code === 127 ? missingCommandHint(r.stderr) : ""), isError: r.timedOut || r.code !== 0, ...(changedFiles.length ? { changedFiles } : {}) };
  },
};

// Files a shell command wrote (heredocs, sed -i, generators), so the evidence ledger sees them
// like edits: in a git workspace, files git reports as changed or new whose mtime is at or after
// the command's start; without git, an mtime walk of the workspace (heavy dirs skipped, scan capped).
const MAX_WALK_FILES = 20_000; // files stat-ed by the non-git fallback
async function shellWrites(ctx: ToolContext, since: number): Promise<string[]> {
  if (ctx.evidence === false) return [];
  if (!existsSync(join(ctx.root, ".git"))) return walkWrites(ctx.root, since);
  const st = await exec("git status --porcelain -uall -z", { root: ctx.root, signal: ctx.signal }, 10_000);
  if (st.code !== 0) return [];
  const out: string[] = [];
  for (const entry of st.stdout.split("\0")) {
    const f = entry.slice(3);
    if (!f || entry[0] === "D" || entry[1] === "D") continue;
    try {
      if (statSync(join(ctx.root, f)).mtimeMs >= since) out.push(f);
    } catch {
      /* gone again */
    }
  }
  return out;
}

export function walkWrites(root: string, since: number): string[] {
  const out: string[] = [];
  let seen = 0;
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (seen >= MAX_WALK_FILES) return;
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (!IGNORED_DIRS.has(e.name)) walk(p);
      } else if (e.isFile()) {
        seen++;
        try {
          if (statSync(p).mtimeMs >= since) out.push(relative(root, p));
        } catch {
          /* gone again */
        }
      }
    }
  };
  walk(root);
  return out;
}

// A missing command usually has a versioned twin on PATH (python -> python3, pip -> pip3.14).
// Look it up instead of guessing, so the model does not burn a turn discovering it.
function versionedOnPath(cmd: string): string[] {
  const found = new Set<string>();
  const re = new RegExp(`^${cmd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[-.]?\\d[\\d.]*$`);
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    try {
      for (const f of readdirSync(dir)) if (re.test(f)) found.add(f);
    } catch {
      /* unreadable PATH entry */
    }
  }
  return [...found].sort((a, b) => a.length - b.length).slice(0, 3);
}
export function missingCommandHint(stderr: string): string {
  const found = [...stderr.matchAll(/command not found: ([\w.+-]+)|(?:^|[\s:])([\w.+-]+): (?:command )?not found(?!:)/g)].map((m) => m[1] ?? m[2]!);
  const cmds = [...new Set(found)].filter((c) => !["sh", "bash", "zsh", "line"].includes(c));
  const hints = cmds.map((c) => {
    const alts = versionedOnPath(c);
    return alts.length ? `\`${c}\` is not installed; use ${alts.map((a) => `\`${a}\``).join(" or ")}` : `\`${c}\` is not installed`;
  });
  return hints.length ? `\n[${hints.join("; ")}]` : "";
}

// The Python interpreter on PATH: macOS and many Linux images ship only python3.
export const pythonBin = () => (Bun.which("python") ? "python" : Bun.which("python3") ? "python3" : "python");

// Detects the project's test command from manifest files.
export function detectTestCommand(root: string): string | null {
  const has = (f: string) => existsSync(join(root, f));
  if (has("package.json")) {
    try {
      const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts?: Record<string, string> };
      const runner = has("bun.lock") || has("bun.lockb") ? "bun" : has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : "npm";
      if (pkg.scripts?.test) return runner === "bun" ? "bun run test" : `${runner} test`;
      // No test script: Bun's built-in runner works on any JS/TS project when installed.
      if (runner === "bun" || Bun.which("bun")) return "bun test";
    } catch {
      /* fall through */
    }
  }
  if (has("Cargo.toml")) return "cargo test";
  if (has("go.mod")) return "go test ./...";
  if (has("pyproject.toml") || has("pytest.ini") || has("setup.py")) return `${pythonBin()} -m pytest -q`;
  if (has("Makefile")) return "make test";
  // No manifest: infer from test files present and runners installed.
  const files = new Bun.Glob("**/*.{test,spec}.{ts,tsx,js,mjs}").scanSync({ cwd: root, onlyFiles: true });
  if (!files.next().done && Bun.which("bun")) return "bun test";
  const py = new Bun.Glob("**/test_*.py").scanSync({ cwd: root, onlyFiles: true });
  if (!py.next().done) return `${pythonBin()} -m pytest -q`;
  if (has("pom.xml")) return "mvn -q test";
  if (has("build.gradle") || has("build.gradle.kts")) return "./gradlew test";
  return null;
}

// A test-name filter in the runner's own syntax: go and pytest take it as a flag; a bare
// positional would be read as a package or path. Other runners take a positional pattern.
export function withFilter(base: string, filter: string): string {
  const q = JSON.stringify(filter);
  if (/^go test\b/.test(base)) return `${base} -run ${q}`;
  if (/-m pytest\b|^pytest\b/.test(base)) return `${base} -k ${q}`;
  return `${base} ${q}`;
}

export const runTestsTool: Tool = {
  readOnly: false,
  spec: {
    name: "run_tests",
    description:
      "Run the project's test suite (auto-detected from package.json, Cargo.toml, go.mod, pyproject.toml, Makefile...). Pass `command` to override, `filter` to append a test name/path filter.",
    inputSchema: {
      type: "object",
      properties: { command: { type: "string" }, filter: { type: "string" } },
    },
  },
  summarize: (i) => `run tests ${i.command ?? ""} ${i.filter ?? ""}`.trim(),
  async run(input, ctx) {
    const base = (input.command as string | undefined) ?? ctx.testCommand ?? detectTestCommand(ctx.root);
    if (!base) throw new ToolError("could not detect a test command; pass `command`");
    const cmd = input.filter ? withFilter(base, String(input.filter)) : base;
    const r = await exec(cmd, ctx, Math.max(ctx.bashTimeoutMs, 300_000));
    return { content: `$ ${cmd}\n${formatExec(r, ctx)}`, isError: r.timedOut || r.code !== 0 };
  },
};
