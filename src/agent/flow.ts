import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { confine } from "../tools/types.ts";
import { SELF_PACED_RUNS, untilMet, type CommandHost, type Stop } from "./commands.ts";

// /flow: a task graph. Each step is a bounded task with a contract (`done`, what an independent
// check must see before the step counts) and the steps it needs. Steps run in dependency order,
// each until the check passes, the step needs the user, or its runs are spent. State lives in a
// file beside the session, so a later /flow resumes: accepted steps are not run again, and a step
// whose definition changed, or that /flow ... redo names, is reset together with everything
// downstream of it. Nothing else is invalidated.
export interface FlowStep {
  id: string;
  task: string;
  done: string;
  needs: string[];
}

export type StepStatus = "pending" | Stop;
export type FlowState = Record<string, { status: StepStatus; spec: string }>;

// Where a flow's state is kept, per flow file, inside the workspace's own .ah directory.
const STATE_DIR = [".ah", "flow-state"];

const specOf = (s: FlowStep) => String(Bun.hash(JSON.stringify([s.task, s.done, [...s.needs].sort()])));

// Parses and checks a flow file; returns its steps in dependency order. Throws on anything malformed.
export function parseFlow(text: string): FlowStep[] {
  const raw = JSON.parse(text) as { steps?: unknown };
  if (!Array.isArray(raw.steps) || !raw.steps.length) throw new Error('a flow is {"steps": [{"id", "task", "done", "needs"?}, ...]}');
  const steps = raw.steps.map((x: Record<string, unknown>, i: number): FlowStep => {
    for (const k of ["id", "task", "done"]) if (typeof x?.[k] !== "string" || !(x[k] as string).trim()) throw new Error(`step ${i + 1}: "${k}" must be a non-empty string`);
    const needs = x.needs ?? [];
    if (!Array.isArray(needs) || needs.some((n) => typeof n !== "string")) throw new Error(`step ${x.id}: "needs" must be a list of step ids`);
    return { id: x.id as string, task: x.task as string, done: x.done as string, needs: needs as string[] };
  });
  const byId = new Map<string, FlowStep>();
  for (const s of steps) {
    if (byId.has(s.id)) throw new Error(`step id "${s.id}" appears twice`);
    byId.set(s.id, s);
  }
  for (const s of steps) for (const n of s.needs) if (!byId.has(n)) throw new Error(`step ${s.id} needs "${n}", which is not a step`);
  // Depth-first topological order; a step met again while still on the path is a cycle.
  const order: FlowStep[] = [];
  const mark = new Map<string, "on" | "done">();
  const visit = (s: FlowStep, path: string[]) => {
    if (mark.get(s.id) === "done") return;
    if (mark.get(s.id) === "on") throw new Error(`steps form a cycle: ${[...path, s.id].join(" -> ")}`);
    mark.set(s.id, "on");
    s.needs.forEach((n) => visit(byId.get(n)!, [...path, s.id]));
    mark.set(s.id, "done");
    order.push(s);
  };
  steps.forEach((s) => visit(s, []));
  return order;
}

// Brings saved state up to date with the steps: a new step, a changed step or the redo step is
// pending, and so is every step downstream of one. Accepted steps elsewhere stay accepted.
export function reconcile(steps: FlowStep[], saved: FlowState, redo?: string): FlowState {
  const state: FlowState = {};
  const reset = new Set<string>();
  for (const s of steps) {
    const spec = specOf(s);
    const prev = saved[s.id];
    const stale = !prev || prev.spec !== spec || s.id === redo || s.needs.some((n) => reset.has(n));
    if (stale) reset.add(s.id);
    // A step that was blocked or exhausted is tried again on the next /flow; only accepted work is kept.
    state[s.id] = { spec, status: !stale && prev.status === "accepted" ? "accepted" : "pending" };
  }
  return state;
}

export async function runFlow(arg: string, h: CommandHost) {
  const [file, verb, redo] = arg.split(/\s+/);
  if (!file || (verb && (verb !== "redo" || !redo))) return h.print("usage: /flow <steps.json> [redo <step>]");
  let steps: FlowStep[];
  try {
    const path = confine(h.root, file); // throws for a path outside the workspace
    if (!existsSync(path)) return h.print(`no such flow file: ${file}`);
    steps = parseFlow(readFileSync(path, "utf8"));
  } catch (err) {
    return h.print(`flow ${file}: ${(err as Error).message}`);
  }
  if (redo && !steps.some((s) => s.id === redo)) return h.print(`flow ${file}: no step "${redo}"`);
  const statePath = join(h.root, ...STATE_DIR, `${basename(file)}.json`);
  const saved = existsSync(statePath) ? (JSON.parse(readFileSync(statePath, "utf8")) as FlowState) : {};
  const state = reconcile(steps, saved, redo);
  const save = () => (mkdirSync(dirname(statePath), { recursive: true }), writeFileSync(statePath, JSON.stringify(state, null, 2)));
  save();
  for (const s of steps) {
    if (state[s.id]!.status === "accepted") continue;
    const waiting = s.needs.filter((n) => state[n]!.status !== "accepted");
    if (waiting.length) {
      h.print(`step ${s.id}: waits on ${waiting.join(", ")}`);
      continue;
    }
    if (h.signal?.aborted) break;
    h.print(`step ${s.id}`);
    const upstream = s.needs.map((n) => `- ${n}: ${steps.find((x) => x.id === n)!.done}`).join("\n");
    const prompt = `${s.task}\n\nThis step is done when: ${s.done}${upstream ? `\n\nAlready done and independently checked (build on it, do not redo it):\n${upstream}` : ""}`;
    state[s.id]!.status = await untilMet(h, prompt, s.done, SELF_PACED_RUNS, `step ${s.id}`);
    save();
    if (state[s.id]!.status === "aborted") break;
  }
  h.print(`flow ${file}:\n${steps.map((s) => `  ${s.id}: ${state[s.id]!.status}`).join("\n")}`);
}
