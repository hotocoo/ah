import { existsSync } from "node:fs";
import { join } from "node:path";
import { buildGraph, outline, symbolReport } from "../tools/graph.ts";
import { confine } from "../tools/types.ts";
import { renderDream } from "./dream.ts";
import { runFlow } from "./flow.ts";
import type { RunSummary } from "./events.ts";
import type { Agent } from "./loop.ts";
import type { Reviewer } from "./review.ts";

// Built-in session commands, shared by the CLI chat and the web console. Each one is a thin
// layer over the agent: /goal and /verify use the independent judge, /advisor sets the
// advisor model the agent consults, /loop repeats runs, /flow runs a graph of checked steps,
// /graph queries the code graph without a model call.
export interface CommandHost {
  agent: Agent;
  root: string;
  run(prompt: string, opts?: { checks?: boolean }): Promise<RunSummary>;
  print(text: string): void;
  signal?: AbortSignal;
  resolveModel?(ref: string): Promise<Reviewer | undefined>; // model ref to a callable reviewer, for /advisor
}

export interface CommandInfo {
  name: string;
  usage: string;
  what: string;
  when: string; // shown beside the name in autocomplete and /help, so a new user knows when to reach for it
}

export const COMMANDS: CommandInfo[] = [
  {
    name: "/goal",
    usage: "/goal <condition>",
    what: "work until an independent check says the condition holds (/goal: show, /goal clear)",
    when: "a task needs many runs and you can say what done looks like",
  },
  {
    name: "/verify",
    usage: "/verify [criterion]",
    what: "independent check of the workspace against the last task (or a criterion)",
    when: "the agent says it is done and you want proof",
  },
  {
    name: "/advisor",
    usage: "/advisor [model|off]",
    what: "give the agent a stronger advisor model it consults on its own (advisor tool); no argument shows the current one",
    when: "a small or fast model does the work and a stronger one should review its approach",
  },
  {
    name: "/loop",
    usage: "/loop [every] [Nx] <task|command>",
    what: "repeat a task, or a command such as /flow, on an interval (30s, 5m, 1h) until stopped or N runs, or back to back until an independent check passes (default 3 runs)",
    when: "polling something, or retrying a task until it passes",
  },
  {
    name: "/flow",
    usage: "/flow <steps.json> [redo|approve <step> | plan <goal>]",
    what: "run a graph of steps in dependency order, each until an independent check passes its `done`; resumes, redoes only a changed step and what depends on it; `plan` has the agent write the steps, `approve` lets a gated step run",
    when: "a job has several parts that build on each other and each can be checked",
  },
  {
    name: "/graph",
    usage: "/graph [symbol|path]",
    what: "code graph: outline, or a symbol's definitions, callers and calls (no model call)",
    when: "you want to see how code connects before asking for a change",
  },
  {
    name: "/memory",
    usage: "/memory",
    what: "what this session recalled from memory, learned and changed, run by run (no model call)",
    when: "you want to review what the agent will remember from this session",
  },
  {
    name: "/dream",
    usage: "/dream",
    what: "consolidate this session into memory: forget what lost trust, save a few notes for later sessions",
    when: "a session taught the agent something about this project worth keeping",
  },
  { name: "/help", usage: "/help", what: "this list", when: "you forget a command" },
];

const USAGE_WIDTH = Math.max(...COMMANDS.map((c) => c.usage.length)) + 2;
export const COMMAND_HELP = COMMANDS.map(
  (c) => `${c.usage.padEnd(USAGE_WIDTH)}${c.what}${c.name === "/help" ? "" : `\n${" ".repeat(USAGE_WIDTH)}use when ${c.when}`}`,
).join("\n");

// A one-line hint after a chat run, from what the harness observed (never the model's own
// account). Shown in `ah chat` and the web console only; `ah run` output stays unchanged.
export function suggestNext(r: RunSummary, hasGoal = false): string | null {
  if (r.outcome === "aborted" || r.outcome === "error") return null;
  if (r.outcome === "timeout") return "Stopped at the wall-clock limit (--wall-timeout).";
  if (r.outcome === "max_turns" || r.outcome === "max_tokens")
    return hasGoal ? null : "Stopped at the turn limit. /goal <what done looks like> keeps going until an independent check agrees.";
  if (r.verdict === "failed") return "A check still fails. /advisor <stronger model> lets the agent ask it for help.";
  if (r.verdict === "unverified" && r.changedFiles.length) return "Files changed but no check ran after the last edit. /verify checks the work.";
  if (r.toolErrors >= 3 && r.toolErrors * 2 >= r.toolCalls) return "Many tool calls failed. /advisor <stronger model> lets the agent ask it for help.";
  return null;
}

const INTERVAL = /^(\d+)(s|m|h)$/;
const COUNT = /^(\d+)x$/;
const UNIT = { s: 1000, m: 60_000, h: 3_600_000 } as const;

const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });

const COMMAND_LINE = new RegExp(`^/(${COMMANDS.map((c) => c.name.slice(1)).join("|")})\\b\\s*([\\s\\S]*)$`);
const NO_MEMORY_MAP = "memory links are off (features.memoryLinks, features.memory and recall.enabled turn them on)";
// Self-paced /loop: how it says it stopped, and the nudge when a run made no edits (shell edits are not tracked, hence "if").
const LOOP_BLOCKED = "loop stopped: blocked, needs you";
const LOOP_EXHAUSTED = "loop stopped: exhausted, not met after";
// Runs a self-paced /loop (no Nx given) and each /flow step gets before it counts as exhausted.
export const SELF_PACED_RUNS = 3;
const LOOP_NO_EDITS = "\nah saw no file edits in the last run and the defect remains: if the last approach changed nothing, try a different one.";
const NO_DREAM = "dream cannot run here: it needs memory (recall.enabled, features.memory), features.dream, a run since the last dream, and a mode other than read-only";

// Returns false when the line is not a command (the caller runs it as a task).
export async function runCommand(line: string, h: CommandHost): Promise<boolean> {
  const m = COMMAND_LINE.exec(line.trim());
  if (!m) return false;
  const [, cmd, rest = ""] = m;
  const arg = rest.trim();
  switch (cmd) {
    case "help":
      h.print(COMMAND_HELP);
      break;
    case "goal":
      if (!arg) h.print(h.agent.goal ? `goal: ${h.agent.goal}` : "no goal set");
      else if (arg === "clear") (h.agent.setGoal(null), h.print("goal cleared"));
      else {
        h.agent.setGoal(arg);
        await h.run(`Work toward this goal until it holds: ${arg}`);
      }
      break;
    case "verify": {
      const j = await h.agent.verify(arg || undefined);
      h.print(`${j.met ? "MET" : j.blocked ? "BLOCKED" : "NOT MET"}${j.check ? ` (\`${j.check.command}\` ${j.check.passed ? "passes" : "fails"})` : ""}\n${j.reason}`);
      break;
    }
    case "advisor": {
      if (!arg) h.print(h.agent.advisorRef ? `advisor: ${h.agent.advisorRef}` : "no advisor. /advisor <model> sets one");
      else if (arg === "off") (h.agent.setReviewer(undefined), h.print("advisor off"));
      else {
        const r = await h.resolveModel?.(arg);
        if (!r) h.print(h.resolveModel ? "the advisor must be a different model from the session's" : "/advisor is not available here");
        else (h.agent.setReviewer(r, arg), h.print(`advisor: ${arg}. The agent calls it when stuck or before finishing.`));
      }
      break;
    }
    case "loop":
      await loop(arg, h);
      break;
    case "flow":
      await runFlow(arg, h);
      break;
    case "memory":
      h.print(h.agent.memoryMap() ?? NO_MEMORY_MAP);
      break;
    case "dream": {
      const d = await h.agent.dream();
      h.print(d ? renderDream(d) : NO_DREAM);
      break;
    }
    case "graph": {
      // A path (has a slash or names an existing entry) gets an outline; anything else is a symbol.
      const isPath = !arg || arg.includes("/") || existsSync(join(h.root, arg));
      h.print(isPath ? outline(h.root, buildGraph(confine(h.root, arg || "."))) : symbolReport(h.root, buildGraph(h.root), arg));
      break;
    }
  }
  return true;
}

async function loop(arg: string, h: CommandHost) {
  const words = arg.split(/\s+/);
  let every = 0;
  let times = 0;
  while (words.length) {
    const w = words[0]!;
    const iv = INTERVAL.exec(w);
    const n = COUNT.exec(w);
    if (iv) every = Number(iv[1]) * UNIT[iv[2] as keyof typeof UNIT];
    else if (n) times = Number(n[1]);
    else break;
    words.shift();
  }
  const task = words.join(" ").trim();
  if (!task) return h.print("usage: /loop [30s|5m|1h] [Nx] <task>");
  // A command on an interval is scheduling (`/loop 1h /flow steps.json`); self-paced needs a task to judge.
  const isCommand = COMMAND_LINE.test(task);
  if (isCommand && (!every || /^\/loop\b/.test(task))) return h.print("/loop runs a command only on an interval, and not /loop itself: /loop 1h /flow steps.json");
  if (!every) {
    const max = times || SELF_PACED_RUNS;
    const stop = await untilMet(h, task, task, max);
    if (stop === "blocked") h.print(LOOP_BLOCKED);
    if (stop === "exhausted") h.print(`${LOOP_EXHAUSTED} ${max} runs`);
    return;
  }
  const max = times || Number.POSITIVE_INFINITY;
  for (let i = 1; i <= max && !h.signal?.aborted; i++) {
    h.print(`loop ${i}${Number.isFinite(max) ? `/${max}` : ""}`);
    if (isCommand) await runCommand(task, h);
    else if ((await h.run(task)).outcome === "aborted") return;
    await wait(every, h.signal);
  }
}

// How a self-paced run of a task ended: the article's accepted / blocked / exhausted, plus a user abort.
export type Stop = "accepted" | "blocked" | "exhausted" | "aborted";

// Runs a task back to back, at most `max` times, until an independent check says `criterion` holds
// or that it needs the user. Shared by self-paced /loop and each /flow step.
export async function untilMet(h: CommandHost, task: string, criterion: string, max: number, label = "loop"): Promise<Stop> {
  let prompt = task;
  for (let i = 1; i <= max; i++) {
    if (h.signal?.aborted) return "aborted";
    h.print(`${label} ${i}/${max}`);
    const r = await h.run(prompt);
    if (r.outcome === "aborted") return "aborted";
    const j = await h.agent.verify(criterion);
    h.print(`${label} ${i}: ${j.met ? "MET" : j.blocked ? "BLOCKED" : "NOT MET"} ${j.reason}`.trim());
    if (j.met) return "accepted";
    if (j.blocked) return "blocked";
    // The next run gets the judge's defects, not the bare task again. No verdict is no defect list.
    prompt = j.noVerdict ? task : `${task}\n\n[ah] Not done yet, per an independent check: ${j.reason}${r.changedFiles.length ? "" : LOOP_NO_EDITS}`;
  }
  return h.signal?.aborted ? "aborted" : "exhausted";
}
