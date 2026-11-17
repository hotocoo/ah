import { textOf, toolCallsOf, type ToolSpec } from "../core/types.ts";
import { recoverToolCalls } from "./toolcall-parser.ts";
import { ProviderError, type Provider } from "../providers/provider.ts";
import { exec, formatExec } from "../tools/shell.ts";
import type { ToolContext } from "../tools/types.ts";

// A second opinion with a fresh context: the advisor (guidance mid-task) and the judge
// (is the goal met?). The reviewer is `advisorModel` when configured, else the session's
// own model; either way it sees the transcript as data, not as its own reasoning, and the
// harness evidence is labelled as the ground truth.
export interface Reviewer {
  provider: Provider;
  model: string;
  contextWindow?: number;
}

export interface ReviewContext {
  task: string;
  goal: string | null;
  transcript: string;
  evidence: string;
}

export interface Judgement {
  met: boolean;
  blocked?: boolean; // cannot progress without the user (a decision, credentials, missing resource)
  noVerdict?: boolean; // the reviewer's reply had no MET / NOT MET / BLOCKED line: no judgement either way
  reason: string;
  check?: { command: string; passed: boolean };
}

const ADVISOR_SYSTEM = `You are a senior engineer advising a coding agent mid-task. You see its transcript and the harness's evidence (real tool results, checks run). Evidence is ground truth; the agent's own claims are not. Give short, concrete, prioritised advice: what is wrong or risky, what it has missed, the next step. Under 200 words. No preamble.`;

const JUDGE_SYSTEM = `You are an independent verifier. Decide whether a coding goal is actually met, from the evidence given: check output, the diff, and the agent's transcript. Do not trust the agent's claims of success; only what the diff and check output show. Answer on the first line with exactly MET, NOT MET or BLOCKED. BLOCKED only when the agent cannot make progress without the user (a decision, credentials, a missing external resource). Then, unless MET, say what is missing, wrong or needed, concretely (file, behaviour), in under 150 words.`;

// The prompt ends on the instruction: a small model that reads the transcript last continues it
// (writes the agent's summary, or a tool call) instead of judging (seen on LFM2.5-2.6B, D62).
// The goal is repeated there too: asked only "is the goal met", the same model approved a
// criterion the diff plainly did not meet, answering for the task it had just read instead.
const judgeAsk = (criterion: string) =>
  `You are the verifier, not the agent: do not continue the transcript or the agent's work. Judge this goal and nothing else:\n${criterion}\n\nDoes the check output, diff and file list above show it holds? If they do not show it, it is NOT MET: what the agent says it did is not evidence, and work toward something else does not count. Call \`verdict\` once, now. Without that tool, reply in text: first line exactly MET, NOT MET or BLOCKED; then, unless MET, what is missing.`;

// Keep the end of a long text: recent work matters most.
export const tail = (s: string, max: number) => (s.length > max ? `[... ${s.length - max} earlier characters omitted]\n${s.slice(-max)}` : s);

// ≈3 characters per token, and at most half the reviewer's window for the material.
export const budget = (r: Reviewer) => Math.floor((r.contextWindow ?? 32_768) * 1.5);

export async function ask(r: Reviewer, system: string, prompt: string, signal?: AbortSignal): Promise<string> {
  let text = "";
  for await (const ev of r.provider.stream({ model: r.model, system, messages: [{ role: "user", content: [{ type: "text", text: prompt }] }], tools: [], maxTokens: 4096, contextWindow: r.contextWindow, signal })) {
    if (ev.type === "done") text = textOf(ev.message);
  }
  return text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
}

// An answer asked for as a call to one tool. A tool-tuned small model shown a transcript
// answers with a tool call whether or not one exists (LFM2.5-2.6B invented `write_memory`
// and `write` for its dream notes in 7 of 8 replies), so the answer is given a real tool to
// land in. Returns the call's input (native, or recovered from text), else null and the text.
// A call whose arguments did not parse (cut off, malformed) is no answer, not an error.
export async function askTool(r: Reviewer, system: string, prompt: string, tool: ToolSpec, signal?: AbortSignal): Promise<{ input: Record<string, unknown> | null; text: string }> {
  try {
    return await askToolOnce(r, system, prompt, tool, signal);
  } catch (err) {
    if (err instanceof ProviderError && (err.code === "invalid_tool_json" || err.code === "tool_parse")) return { input: null, text: "" };
    throw err;
  }
}
async function askToolOnce(r: Reviewer, system: string, prompt: string, tool: ToolSpec, signal?: AbortSignal): Promise<{ input: Record<string, unknown> | null; text: string }> {
  for await (const ev of r.provider.stream({ model: r.model, system, messages: [{ role: "user", content: [{ type: "text", text: prompt }] }], tools: [tool], maxTokens: ANSWER_MAX_TOKENS, contextWindow: r.contextWindow, signal })) {
    if (ev.type !== "done") continue;
    const message = recoverToolCalls(ev.message, [tool.name], "answer")?.message ?? ev.message;
    return { input: toolCallsOf(message).find((c) => c.name === tool.name)?.input ?? null, text: textOf(ev.message).replace(/<think>[\s\S]*?<\/think>/g, "").trim() };
  }
  return { input: null, text: "" };
}

export async function advise(r: Reviewer, c: ReviewContext, question?: string, signal?: AbortSignal): Promise<string> {
  const b = budget(r);
  const prompt = [`<task>\n${c.task}\n</task>`, c.goal ? `<goal>\n${c.goal}\n</goal>` : "", `<evidence source="harness">\n${c.evidence}\n</evidence>`, `<transcript>\n${quoted(c.transcript, b)}\n</transcript>`, question ? `The agent asks: ${question}` : "Advise the agent on how to proceed."];
  return (await ask(r, ADVISOR_SYSTEM, prompt.filter(Boolean).join("\n\n"), signal)) || "(the advisor returned nothing)";
}

// The transcript goes to a reviewer as a quotation ("> " on every line). Unquoted, its
// "## assistant" turns read as a conversation to carry on, and a small model carried on.
export const quoted = (transcript: string, max: number) => tail(transcript, max).replace(/^/gm, "> ");

const ANSWER_MAX_TOKENS = 1024; // a structured answer is a few lines; a longer one is a model that lost the thread
const FILE_LIST_MAX = 200; // workspace files listed for the judge
const REASKS = 1; // extra asks when a reply is not in the form asked for
const REPLY_ECHO_CHARS = 400;

const VERDICT_TOOL: ToolSpec = {
  name: "verdict",
  description: "Give the verification verdict.",
  inputSchema: { type: "object", properties: { verdict: { type: "string", enum: ["MET", "NOT MET", "BLOCKED"] }, reason: { type: "string", description: "Unless MET: what is missing, wrong or needed, concretely (file, behaviour)." } }, required: ["verdict", "reason"] },
};

// Exit codes a POSIX shell gives when a command could not be started at all.
const NOT_STARTED = new Set([126, 127]);
// A check whose runner is not installed here did not fail: it never ran. The shell's exit code
// says so, and so does an interpreter that cannot import the module the command names
// (`python3 -m pytest` without pytest). A missing module the command does not name is a real failure.
export function checkCouldNotRun(command: string, res: { code: number | null; stdout: string; stderr: string }): boolean {
  if (res.code !== null && NOT_STARTED.has(res.code)) return true;
  const missing = /No module named ['"]?([\w.]+)/.exec(`${res.stderr}\n${res.stdout}`)?.[1];
  return Boolean(res.code && missing && command.split(/\s+/).includes(missing));
}

// The check decides alone when it fails: a model cannot talk a failing test into a pass.
// A check that could not run decides nothing; the judge is told so and reads the diff.
export async function judge(r: Reviewer, c: ReviewContext, criterion: string, ws: { toolContext: ToolContext; testCommand?: string | null }, signal?: AbortSignal): Promise<Judgement> {
  const b = budget(r);
  const ctx = { ...ws.toolContext, signal };
  let check: Judgement["check"];
  let checkText = "No test command detected; judge from the diff.";
  let unrunnable = false;
  if (ws.testCommand) {
    const res = await exec(ws.testCommand, ctx, Math.max(ws.toolContext.bashTimeoutMs, 300_000));
    unrunnable = checkCouldNotRun(ws.testCommand, res);
    if (!unrunnable) check = { command: ws.testCommand, passed: res.code === 0 && !res.timedOut };
    checkText = `$ ${ws.testCommand}\n${tail(formatExec(res), Math.floor(b / 4))}${unrunnable ? "\n\nThis check could not run here (its runner is not installed), so it says nothing about the code. Judge from the diff." : ""}`;
  }
  const status = await exec("git status --short 2>/dev/null; git diff HEAD 2>/dev/null", ctx, 30_000);
  // What exists, so a goal about a file that is not in the diff can be judged (asked whether a
  // README documented something, the judge said MET with no README in the workspace).
  const files = await exec(`git ls-files --cached --others --exclude-standard 2>/dev/null | head -n ${FILE_LIST_MAX}`, ctx, 30_000);
  const prompt = [`<goal>\n${criterion}\n</goal>`, `<check>\n${checkText}\n</check>`, `<evidence source="harness">\n${c.evidence}\n</evidence>`, `<diff>\n${tail(status.stdout || "(no git repository or no changes)", Math.floor(b / 2))}\n</diff>`, `<files note="every file in the workspace${files.stdout.split("\n").length > FILE_LIST_MAX ? ` (first ${FILE_LIST_MAX})` : ""}">\n${files.stdout.trim() || "(not a git repository: unknown)"}\n</files>`, `<transcript>\n${quoted(c.transcript, Math.floor(b / 4))}\n</transcript>`, judgeAsk(criterion)].join("\n\n");
  const VERDICT = /^\W*(NOT\s+MET|MET|BLOCKED)\b/i;
  const first = await askTool(r, JUDGE_SYSTEM, prompt, VERDICT_TOOL, signal);
  let verdict = first.input ? `${String(first.input.verdict ?? "")}\n${String(first.input.reason ?? "")}` : first.text;
  // A reply that is not a verdict (the agent's summary continued, some other tool called) is
  // asked for again as plain text, shown as what not to do.
  for (let i = 0; i < REASKS && !VERDICT.test(verdict); i++)
    verdict = await ask(r, JUDGE_SYSTEM, `${prompt}\n\nYour last reply was not a verdict:\n<reply>\n${(verdict.trim() || "(a call to some other tool)").slice(0, REPLY_ECHO_CHARS)}\n</reply>\nYou have nothing to continue. Reply in plain text, starting with MET, NOT MET or BLOCKED.`, signal);
  const said = VERDICT.exec(verdict)?.[1]?.toUpperCase().replace(/\s+/, " ");
  const reason = `${unrunnable ? `\`${ws.testCommand}\` could not run here (runner not installed); judged from the diff. ` : ""}${verdict.replace(/^\W*(NOT\s+MET|MET|BLOCKED)\b[:.\s-]*/i, "").trim()}`;
  if (check && !check.passed) return { met: false, reason: `\`${check.command}\` fails. ${reason}`.trim(), check };
  return { met: said === "MET", ...(said === "BLOCKED" ? { blocked: true } : {}), ...(said ? {} : { noVerdict: true }), reason: said ? reason || "(no reason given)" : `verifier gave no MET/NOT MET verdict: ${verdict.slice(0, 300)}`, check };
}
