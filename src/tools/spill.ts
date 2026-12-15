import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { MAX_OUTPUT_CHARS, truncate, type ToolContext } from "./types.ts";

// Output over MAX_OUTPUT_CHARS is shown as head + tail; the whole text goes to a file the model can read in ranges.
export const SPILL_VIEW_CHARS = 8000;
const HEAD_SHARE = 0.6; // of the view: the command's start; the rest is its end (summary, exit code)

const dirs = new Set<string>();
process.on("exit", () => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

// Whole lines from the start and end of `text` within `budget` chars each side (a single line longer than that is clipped).
function headTail(lines: string[], budget: number): { head: string[]; tail: string[] } {
  const take = (src: string[], max: number) => {
    const out: string[] = [];
    let n = 0;
    for (const l of src) {
      if (n + l.length + 1 > max && out.length) break;
      out.push(l.length + 1 > max ? l.slice(0, max) : l);
      n += l.length + 1;
    }
    return out;
  };
  const head = take(lines, Math.floor(budget * HEAD_SHARE));
  const tail = take(lines.slice(head.length).reverse(), budget - Math.floor(budget * HEAD_SHARE)).reverse();
  return { head, tail };
}

// Full text to a file under the session's spill dir; the model gets the view plus the path. Falls back to
// plain truncation when spilling is off or the file cannot be written.
export function spillOutput(ctx: ToolContext, text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  if (ctx.fullOutputs) return truncate(text);
  try {
    if (!ctx.spill) {
      const dir = join(tmpdir(), "ah-out", crypto.randomUUID());
      mkdirSync(dir, { recursive: true });
      dirs.add(dir);
      // Real path: macOS tmpdir is a symlink, and spillPath compares real paths.
      ctx.spill = { dir: realpathSync(dir), n: 0 };
    }
    const file = join(ctx.spill.dir, `${++ctx.spill.n}.txt`);
    writeFileSync(file, text);
    const lines = text.split("\n");
    const { head, tail } = headTail(lines, SPILL_VIEW_CHARS);
    const omitted = lines.length - head.length - tail.length;
    return `${head.join("\n")}\n[... ${omitted} lines omitted ...]\n${tail.join("\n")}\n[full output: ${file} (${lines.length} lines); read ranges with read_file or grep]`;
  } catch {
    return truncate(text);
  }
}

// An absolute path inside the session's spill dir: read_file and grep may read it though it lies outside the
// workspace. Real paths are compared, so a symlink planted in the dir cannot lead elsewhere.
export function spillPath(ctx: ToolContext, p: unknown): string | null {
  if (!ctx.spill || typeof p !== "string" || !isAbsolute(p)) return null;
  try {
    const real = realpathSync(resolve(p));
    const r = relative(ctx.spill.dir, real);
    return r === "" || r.startsWith("..") || isAbsolute(r) ? null : real;
  } catch {
    return null;
  }
}
