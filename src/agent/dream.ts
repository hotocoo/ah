import { renderSessionMap, memNode, type MemoryStore } from "../memory/store.ts";
import type { ToolSpec } from "../core/types.ts";
import { askTool, budget, quoted, type Reviewer } from "./review.ts";

// Dream: consolidation after the work, as sleep does for memory. One model call, with the
// `remember` tool below as its only tool. First it forgets what recall already ignores (trust below the floor). Then it reads
// the session (the harness's map of runs, verdicts, recalled and learned memories, the
// evidence and the transcript) and writes a few notes a later session would have wanted
// at its start. Model-written text is a claim, so it is saved as a workspace `note`
// (never a lesson, never global) and recall labels it unverified.

const NOTE_MAX_CHARS = 300;
const KNOWN_LIMIT = 40; // existing memories shown, so the dream does not repeat them

const system = (max: number) =>
  `You consolidate a coding agent's finished session into long-term memory: at most ${max} facts about the project that a different task in it would need. The harness's records are ground truth. Never describe what this session changed or fixed: that is already in the code. Leave out anything already in <known> and anything the records do not support.`;

// The notes are asked for as fixed slots, through a tool (see askTool). Asked for free-form
// facts, a small model narrated the session ("the bug was...", "the fix changed X to Y":
// 10 of 18 notes on LFM2.5-2.6B, D64). A slot with nothing real is NONE.
// (No slot for the test command: the harness detects it itself, and the model filled that slot with a recap.)
const SLOTS = {
  convention: "A rule this codebase follows that its code must keep following.",
  pitfall: "A mistake the agent made with the tools or the environment that another task could repeat, and how to avoid it. Not the bug it was asked to fix.",
};
const REMEMBER: ToolSpec = {
  name: "remember",
  description: "Save facts about the project for later sessions. Write NONE in a field with nothing real to say.",
  inputSchema: { type: "object", properties: Object.fromEntries(Object.entries(SLOTS).map(([k, description]) => [k, { type: "string", description }])), required: Object.keys(SLOTS) },
};
const ASK = `Do not summarise or continue the transcript. Call \`remember\` once, about the PROJECT, not about this session. Without that tool, write the same as lines:\n${Object.keys(SLOTS).map((k) => `- ${k}: ...`).join("\n")}`;
const EMPTY_SLOT = /(^|:\s*)none\.?$/i;
const label = (key: string) => key[0]!.toUpperCase() + key.slice(1);

const clean = (notes: string[], max: number) => [...new Set(notes.map((n) => n.trim().slice(0, NOTE_MAX_CHARS)))].filter((n) => n && !EMPTY_SLOT.test(n)).slice(0, max);
export const parseNotes = (reply: string, max: number): string[] => clean([...reply.matchAll(/^\s*[-*]\s+(.+)$/gm)].map((m) => m[1]!), max);
// The slots of a `remember` call, as labelled notes.
export const slotNotes = (input: Record<string, unknown>, max: number): string[] =>
  clean(Object.keys(SLOTS).flatMap((k) => (typeof input[k] === "string" && !EMPTY_SLOT.test(input[k].trim()) ? [`${label(k)}: ${input[k].trim()}`] : [])), max);

export interface DreamResult {
  notes: { id: number; text: string }[];
  forgotten: string[]; // text of the memories deleted
}

export async function dream(
  r: Reviewer,
  store: MemoryStore,
  o: { session: string; scope: string; transcript: string; evidence: string; maxNotes: number; links: boolean },
  signal?: AbortSignal,
): Promise<DreamResult> {
  const forgotten = store.prune([o.scope]);
  const known = store.list([o.scope], KNOWN_LIMIT).map((m) => `- ${m.text}`);
  const prompt = [
    `<session source="harness">\n${renderSessionMap(store.sessionMap(o.session))}\n</session>`,
    `<evidence source="harness">\n${o.evidence}\n</evidence>`,
    `<known>\n${known.join("\n") || "(nothing yet)"}\n</known>`,
    `<transcript>\n${quoted(o.transcript, Math.floor(budget(r) / 2))}\n</transcript>`,
    ASK,
  ].join("\n\n");
  // Only what memory does not hold yet counts as a note (a second dream of the same session repeats itself).
  const reply = await askTool(r, system(o.maxNotes), prompt, REMEMBER, signal);
  const fresh = (reply.input ? slotNotes(reply.input, o.maxNotes) : parseNotes(reply.text, o.maxNotes)).filter((text) => !store.has(o.scope, text));
  const notes = fresh.map((text) => {
    const id = store.save({ scope: o.scope, kind: "note", text, sourceRun: o.session });
    if (o.links) store.link(o.session, "dreamed", memNode(id));
    return { id, text };
  });
  return { notes, forgotten };
}

export const renderDream = (d: DreamResult): string =>
  [d.notes.length ? `dream: ${d.notes.length} note${d.notes.length === 1 ? "" : "s"} saved (unverified until a run that recalls them is verified)` : "dream: nothing worth keeping", ...d.notes.map((n) => `  #${n.id} ${n.text}`), d.forgotten.length ? `forgot ${d.forgotten.length} memor${d.forgotten.length === 1 ? "y" : "ies"} that had lost trust` : "", ...d.forgotten.map((t) => `  - ${t}`)].filter(Boolean).join("\n");
