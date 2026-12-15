import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { applyEditTolerant } from "./edit-match.ts";
import { needsRead, syntaxNote } from "./fs.ts";
import { confine, rel, str, ToolError, type Tool, type ToolContext } from "./types.ts";

// Codex patch envelope: *** Begin Patch / Add|Update|Delete File / @@ hunks / *** End Patch.
interface Hunk {
  old: string[];
  new: string[];
  text: string; // as written, for error messages
}
type Op =
  | { kind: "add"; path: string; lines: string[] }
  | { kind: "delete"; path: string }
  | { kind: "update"; path: string; moveTo?: string; hunks: Hunk[] };

const FILE_HEADER = /^\*\*\* (Add File|Update File|Delete File): (.+)$/;

export function parsePatch(patch: string): Op[] {
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  while (lines.length && lines[0]!.trim() === "") lines.shift();
  while (lines.length && lines.at(-1)!.trim() === "") lines.pop();
  if (lines[0]?.trim() !== "*** Begin Patch") throw new ToolError("patch must start with `*** Begin Patch`");
  if (lines.at(-1)?.trim() !== "*** End Patch") throw new ToolError("patch must end with `*** End Patch`");
  const body = lines.slice(1, -1);
  const ops: Op[] = [];
  let i = 0;
  while (i < body.length) {
    const m = FILE_HEADER.exec(body[i]!);
    if (!m) throw new ToolError(`patch line ${i + 2}: expected \`*** Add File: p\`, \`*** Update File: p\` or \`*** Delete File: p\`, got ${JSON.stringify(body[i])}`);
    const path = m[2]!.trim();
    i++;
    const start = i;
    while (i < body.length && !FILE_HEADER.test(body[i]!)) i++;
    const sect = body.slice(start, i);
    if (m[1] === "Delete File") ops.push({ kind: "delete", path });
    else if (m[1] === "Add File") {
      const bad = sect.findIndex((l) => !l.startsWith("+"));
      if (bad >= 0) throw new ToolError(`Add File ${path}: every line must start with "+", got ${JSON.stringify(sect[bad])}`);
      ops.push({ kind: "add", path, lines: sect.map((l) => l.slice(1)) });
    } else {
      let moveTo: string | undefined;
      if (sect[0]?.startsWith("*** Move to: ")) moveTo = sect.shift()!.slice("*** Move to: ".length).trim();
      const hunks: Hunk[] = [];
      let cur: string[] | null = null;
      const flush = () => {
        if (cur?.length) hunks.push(toHunk(path, cur));
        cur = null;
      };
      for (const l of sect) {
        if (l.startsWith("@@")) {
          flush();
          cur = [];
        } else if (l.trim() === "*** End of File") continue;
        else (cur ??= []).push(l);
      }
      flush();
      if (!hunks.length && !moveTo) throw new ToolError(`Update File ${path}: no hunks`);
      ops.push({ kind: "update", path, moveTo, hunks });
    }
  }
  if (!ops.length) throw new ToolError("patch has no file operations");
  return ops;
}

function toHunk(path: string, ls: string[]): Hunk {
  const h: Hunk = { old: [], new: [], text: ls.join("\n") };
  for (const l of ls) {
    const c = l[0];
    if (c === "+") h.new.push(l.slice(1));
    else if (c === "-") h.old.push(l.slice(1));
    else if (c === " " || l === "") {
      h.old.push(l.slice(1));
      h.new.push(l.slice(1));
    } else throw new ToolError(`Update File ${path}: hunk lines must start with " ", "-" or "+", got ${JSON.stringify(l)}`);
  }
  return h;
}

export function applyHunks(text: string, path: string, hunks: Hunk[], exact: boolean, onInexact?: () => never): string {
  let out = text;
  hunks.forEach((h, n) => {
    try {
      if (!h.old.some((l) => l.trim() !== "")) {
        // No context to locate: pure insertion goes at the end of the file.
        const nl = out.endsWith("\n") || out === "" ? "" : "\n";
        out = `${out}${nl}${h.new.join("\n")}\n`;
      } else out = applyEditTolerant(out, h.old.join("\n"), h.new.join("\n"), false, exact, onInexact).text;
    } catch (err) {
      if (!(err instanceof ToolError) || err.message.startsWith("old_string does not match")) throw err;
      throw new ToolError(`hunk ${n + 1} of ${path} did not apply; nothing was changed. ${err.message.replace(/old_string/g, "the hunk's context and - lines")}\nThe hunk:\n${h.text}`);
    }
  });
  return out;
}

export const applyPatchTool: Tool = {
  readOnly: false,
  spec: {
    name: "apply_patch",
    description:
      "Apply a multi-file patch in one call. Format: `*** Begin Patch`, then per file `*** Add File: p` (every line prefixed `+`), `*** Update File: p` (optional `*** Move to: q`, then hunks introduced by `@@`, lines prefixed ` ` context, `-` removed, `+` added) or `*** Delete File: p`, then `*** End Patch`. Context lines locate the hunk (indentation-tolerant). All-or-nothing: if any hunk fails nothing is written. Read files before updating or deleting them.",
    inputSchema: { type: "object", properties: { patch: { type: "string", description: "The whole patch text" } }, required: ["patch"] },
  },
  summarize: (i) => {
    const files = [...String(i.patch ?? "").matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1]);
    return `patch ${files.join(", ") || "(no files)"}`;
  },
  async run(input, ctx: ToolContext) {
    const ops = parsePatch(str(input, "patch"));
    // Virtual file state so later operations see earlier ones; nothing touches disk until all validate.
    const state = new Map<string, string | null>();
    const get = (abs: string) => (state.has(abs) ? state.get(abs)! : existsSync(abs) ? readFileSync(abs, "utf8") : null);
    const notes: string[] = [];
    const needRead = (p: string, abs: string) => {
      if (!ctx.readFiles.has(abs)) throw new ToolError(`read ${p} before patching it; nothing was changed`);
    };
    for (const op of ops) {
      const abs = confine(ctx.root, op.path);
      const cur = get(abs);
      if (op.kind === "add") {
        if (cur !== null) throw new ToolError(`Add File ${op.path}: it already exists; use Update File. Nothing was changed.`);
        state.set(abs, op.lines.join("\n") + "\n");
        notes.push(`added ${op.path} (${op.lines.length} lines)`);
      } else if (op.kind === "delete") {
        if (cur === null) throw new ToolError(`Delete File ${op.path}: file not found. Nothing was changed.`);
        needRead(op.path, abs);
        state.set(abs, null);
        notes.push(`deleted ${op.path}`);
      } else {
        if (cur === null) throw new ToolError(`Update File ${op.path}: file not found. Nothing was changed.`);
        const unread = !ctx.readFiles.has(abs);
        const next = applyHunks(cur, op.path, op.hunks, ctx.exactEdits === true, unread ? () => needsRead(op.path, abs, cur, ctx) : undefined);
        if (op.moveTo) {
          const dest = confine(ctx.root, op.moveTo);
          if (dest !== abs && get(dest) !== null) throw new ToolError(`Move to ${op.moveTo}: it already exists. Nothing was changed.`);
          if (dest !== abs) state.set(abs, null);
          state.set(dest, next);
        } else state.set(abs, next);
        notes.push(`updated ${op.path}${op.moveTo ? ` -> ${op.moveTo}` : ""} (${op.hunks.length} hunks)`);
      }
    }
    const changedFiles: string[] = [];
    let warn = "";
    for (const [abs, text] of state) {
      changedFiles.push(rel(ctx.root, abs));
      if (text === null) rmSync(abs, { force: true });
      else {
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, text);
        ctx.readFiles.add(abs);
        if (ctx.syntaxCheck !== false) warn += syntaxNote(abs, text).replace("the file", rel(ctx.root, abs));
      }
    }
    return { content: notes.join("\n") + warn, changedFiles };
  },
};
