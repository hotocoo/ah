import { existsSync, mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { AH_HOME } from "../config.ts";

// Starts a local model server for someone who has model files but no running server.
// One llama.cpp router process lists every GGUF found on disk and loads a model on its
// first request, so the existing model pickers do the rest.

export interface LocalModelFile {
  name: string; // preset id the router lists it under
  path: string;
  sizeBytes: number;
}

// Where model files usually live: the Hugging Face cache and LM Studio's folders.
export function modelDirs(env: Record<string, string | undefined> = process.env, home = homedir()): string[] {
  const hf = env.HF_HUB_CACHE ?? join(env.HF_HOME ?? join(home, ".cache", "huggingface"), "hub");
  return [hf, join(home, ".lmstudio", "models"), join(home, ".cache", "lm-studio", "models")].filter((d) => existsSync(d));
}

// A Hugging Face cache path names its repo: .../models--Org--Repo/snapshots/<rev>/file.gguf
const hfRepo = (p: string) => /models--([^/\\]+?)--([^/\\]+)[/\\]snapshots/.exec(p)?.slice(1, 3).join("/") ?? null;

const MAX_DEPTH = 8;

export function localModelFiles(dirs = modelDirs()): LocalModelFile[] {
  const seen = new Set<string>();
  const out: LocalModelFile[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > MAX_DEPTH) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // unreadable directory
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (/\.gguf$/i.test(e.name) && !/mmproj/i.test(e.name) && !/-000(0[2-9]|[1-9]\d)-of-\d+\.gguf$/i.test(e.name)) {
        let real: string;
        try {
          real = realpathSync(p); // HF snapshots are symlinks into blobs/
        } catch {
          continue; // dangling link: download incomplete
        }
        if (seen.has(real)) continue;
        seen.add(real);
        const repo = hfRepo(p);
        const stem = basename(p).replace(/\.gguf$/i, "");
        out.push({ name: repo ? `${repo}:${stem}` : stem, path: p, sizeBytes: statSync(real).size });
      }
    }
  };
  for (const d of dirs) walk(d, 0);
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// Repos llama.cpp already lists from its own download cache ("N. org/repo:QUANT").
function llamaCacheRepos(bin: string): Set<string> {
  const r = Bun.spawnSync([bin, "--cache-list"], { stdout: "pipe", stderr: "pipe", timeout: 15_000 });
  const text = `${r.stdout.toString()}\n${r.stderr.toString()}`;
  return new Set([...text.matchAll(/^\s*\d+\.\s+([^\s:]+)/gm)].map((m) => m[1]!));
}

export function presetIni(files: LocalModelFile[], skipRepos = new Set<string>()): string {
  return files
    .filter((f) => !skipRepos.has(f.name.split(":")[0]!))
    .map((f) => `[${f.name}]\nmodel = ${f.path}\n`)
    .join("\n");
}

let managed: { proc: ReturnType<typeof Bun.spawn>; port: number; baseURL: string } | null = null;

export const managedServer = () => (managed && managed.proc.exitCode === null ? { port: managed.port, baseURL: managed.baseURL, pid: managed.proc.pid } : null);

async function freePort(): Promise<number> {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = s.port;
  s.stop(true);
  return port;
}

// Spawns the router. It serves the model list at once and loads weights on first use,
// so this returns as soon as /health answers. Dies with ah (no hidden process, D49).
export async function startLocalServer(opts: { bin?: string; files?: LocalModelFile[]; timeoutMs?: number; iniPath?: string } = {}) {
  const running = managedServer();
  if (running) return running;
  const bin = opts.bin ?? Bun.which("llama-server");
  if (!bin) throw new Error("llama-server is not installed. Install llama.cpp (macOS: brew install llama.cpp), then try again.");
  const files = opts.files ?? localModelFiles();
  const ini = opts.iniPath ?? join(AH_HOME, "llama-models.ini");
  mkdirSync(dirname(ini), { recursive: true });
  writeFileSync(ini, presetIni(files, llamaCacheRepos(bin)));
  const port = await freePort();
  // --models-max 1: loading another model unloads the previous one instead of running out of memory.
  const proc = Bun.spawn([bin, "--host", "127.0.0.1", "--port", String(port), "--jinja", "--models-preset", ini, "--models-max", "1"], { stdout: "ignore", stderr: "pipe" });
  const baseURL = `http://127.0.0.1:${port}`;
  managed = { proc, port, baseURL };
  // `kill <pid>` or quitting from Activity Monitor sends SIGTERM, whose default exit skips the
  // exit hook: stop the router first so a loaded model never keeps running unseen.
  process.once("SIGTERM", () => (managed?.proc.kill(), process.exit(143)));
  const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      const err = (await new Response(proc.stderr as ReadableStream).text()).trim().split("\n").slice(-3).join("\n");
      managed = null;
      throw new Error(`llama-server exited: ${err || `code ${proc.exitCode}`}`);
    }
    const ok = await fetch(`${baseURL}/health`).then((r) => r.ok, () => false);
    if (ok) return { port, baseURL, pid: proc.pid };
    await Bun.sleep(250);
  }
  stopLocalServer();
  throw new Error("llama-server did not answer within 30 s");
}

export function stopLocalServer(): boolean {
  if (!managed) return false;
  managed.proc.kill();
  managed = null;
  return true;
}

// Ctrl-C and a closed terminal reach the child too: it shares ah's process group.
process.on("exit", () => managed?.proc.kill());
