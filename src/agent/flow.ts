import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { confine } from "../tools/types.ts";
import { SELF_PACED_RUNS, untilMet, type CommandHost, type Stop } from "./commands.ts";

// /flow: a task graph. Each step is a bounded task with a contract (`done`, what an independent
// check must see before the step counts) and the steps it needs. Steps run in dependency order,
// each until the check passes, the step needs the user, or its runs are spent. State lives in a
// file beside the session, so a later /flow resumes: accepted steps are not run again, and a step
// whose definition changed, or that /flow ... redo names, is reset together with everything
// downstream of it. Nothing else is invalidated. A step marked "approve" runs only after
// /flow ... approve names it; `/flow <file> plan <goal>` has the agent write the steps file.
export interface FlowStep {
  id: string;
  task: string;
  done: string;
  needs: string[];
  approve: boolean;
}

export type StepStatus = "pending" | Stop;
export type FlowState = Record<string, { status: StepStatus; spec: string; approved?: boolean }>;

const USAGE = "usage: /flow <steps.json> [redo <step> | approve <step> | plan <goal>]";
// What the agent is told when it writes a steps file; parseFlow checks what comes back.
const FORMAT = `a JSON object {"steps": [{"id": "short-id", "task": "what to do, self-contained", "done": "what an independent check of the workspace must see", "needs": ["ids of steps this one builds on"], "approve": false}]}. Keep steps small and each checkable; "needs" only where a step really uses another's result; "approve": true only for a step that is risky or hard to undo (deleting data, migrations, publishing)`;
// Repair runs the agent gets when the steps file it wrote does not parse.
const PLAN_REPAIRS = 1;

// Where a flow's state is kept, per flow file, inside the workspace's own .ah directory.
const STATE_DIR = [".ah", "flow-state"];

const specOf = (s: FlowStep) => String(Bun.hash(JSON.stringify([s.task, s.done, [...s.needs].sort(), s.approve])));

// Parses and checks a flow file; returns its steps in dependency order. Throws on anything malformed.
export function parseFlow(text: string): FlowStep[] {
  const raw = JSON.parse(text) as { steps?: unknown };
  if (!Array.isArray(raw.steps) || !raw.steps.length) throw new Error('a flow is {"steps": [{"id", "task", "done", "needs"?}, ...]}');
  const steps = raw.steps.map((x: Record<string, unknown>, i: number): FlowStep => {
    for (const k of ["id", "task", "done"]) if (typeof x?.[k] !== "string" || !(x[k] as string).trim()) throw new Error(`step ${i + 1}: "${k}" must be a non-empty string`);
    const needs = x.needs ?? [];
    if (!Array.isArray(needs) || needs.some((n) => typeof n !== "string")) throw new Error(`step ${x.id}: "needs" must be a list of step ids`);
    if (x.approve !== undefined && typeof x.approve !== "boolean") throw new Error(`step ${x.id}: "approve" must be true or false`);
    return { id: x.id as string, task: x.task as string, done: x.done as string, needs: needs as string[], approve: x.approve === true };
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
    // An approval is for the step as it was defined then: a changed step must be approved again.
    state[s.id] = { spec, status: !stale && prev.status === "accepted" ? "accepted" : "pending", ...(prev?.approved && prev.spec === spec ? { approved: true } : {}) };
  }
  return state;
}

export async function runFlow(arg: string, h: CommandHost) {
  const [file, verb, ...rest] = arg.split(/\s+/);
  const target = rest.join(" ");
  if (!file || (verb && (!["redo", "approve", "plan"].includes(verb) || !target))) return h.print(USAGE);
  let path: string;
  try {
    path = confine(h.root, file); // throws for a path outside the workspace
  } catch (err) {
    return h.print(`flow ${file}: ${(err as Error).message}`);
  }
  if (verb === "plan") return plan(file, path, target, h);
  if (!existsSync(path)) return h.print(`no such flow file: ${file} (/flow ${file} plan <goal> writes one)`);
  let steps: FlowStep[];
  try {
    steps = parseFlow(readFileSync(path, "utf8"));
  } catch (err) {
    return h.print(`flow ${file}: ${(err as Error).message}`);
  }
  const redo = verb === "redo" ? target : undefined;
  if (verb && !steps.some((s) => s.id === target)) return h.print(`flow ${file}: no step "${target}"`);
  const statePath = join(h.root, ...STATE_DIR, `${basename(file)}.json`);
  const saved = existsSync(statePath) ? (JSON.parse(readFileSync(statePath, "utf8")) as FlowState) : {};
  const state = reconcile(steps, saved, redo);
  if (verb === "approve") state[target]!.approved = true;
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
    if (s.approve && !state[s.id]!.approved) {
      state[s.id]!.status = "blocked";
      h.print(`step ${s.id}: needs your approval first. Read it in ${file}, then /flow ${file} approve ${s.id}`);
      continue;
    }
    h.print(`step ${s.id}`);
    const upstream = s.needs.map((n) => `- ${n}: ${steps.find((x) => x.id === n)!.done}`).join("\n");
    const prompt = `${s.task}\n\nThis step is done when: ${s.done}${upstream ? `\n\nAlready done and independently checked (build on it, do not redo it):\n${upstream}` : ""}`;
    state[s.id]!.status = await untilMet(h, prompt, s.done, SELF_PACED_RUNS, `step ${s.id}`);
    save();
    if (state[s.id]!.status === "aborted") break;
  }
  h.print(`flow ${file}:\n${steps.map((s) => `  ${s.id}: ${state[s.id]!.status}`).join("\n")}`);
}

// The agent writes the steps file for a goal; the harness checks it and shows it. Nothing runs
// until the user starts it with /flow <file>, so the plan itself is reviewed first.
async function plan(file: string, path: string, goal: string, h: CommandHost) {
  let prompt = `Do not do the work yet. Break this goal into a flow of steps and write it to ${file} as ${FORMAT}. Read what you need to plan well, but write only ${file} and do not run the project's tests: an independent check runs each step later.\n\nGoal: ${goal}`;
  for (let i = 0; i <= PLAN_REPAIRS; i++) {
    if ((await h.run(prompt, { checks: false })).outcome === "aborted") return;
    try {
      if (!existsSync(path)) throw new Error(`${file} was not written`);
      const steps = parseFlow(readFileSync(path, "utf8"));
      return h.print(`flow ${file}: ${steps.length} steps\n${steps.map((s) => `  ${s.id}${s.needs.length ? ` (after ${s.needs.join(", ")})` : ""}${s.approve ? " [approve]" : ""}: ${s.task}\n    done when: ${s.done}`).join("\n")}\nReview or edit ${file}, then /flow ${file} runs it.`);
    } catch (err) {
      prompt = `${file} is not a valid flow: ${(err as Error).message}. Rewrite it as ${FORMAT}.`;
    }
  }
  h.print(`flow ${file}: the agent did not write a valid flow. ${prompt.split(". Rewrite")[0]}`);
}
