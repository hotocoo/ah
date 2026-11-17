import { renderSessionMap, memNode, type MemoryStore } from "../memory/store.ts";
import { ask, budget, tail, type Reviewer } from "./review.ts";

// Dream: consolidation after the work, as sleep does for memory. No tools and one model
// call. First it forgets what recall already ignores (trust below the floor). Then it reads
// the session (the harness's map of runs, verdicts, recalled and learned memories, the
// evidence and the transcript) and writes a few notes a later session would have wanted
// at its start. Model-written text is a claim, so it is saved as a workspace `note`
// (never a lesson, never global) and recall labels it unverified.

const NOTE_MAX_CHARS = 300;
const KNOWN_LIMIT = 40; // existing memories shown, so the dream does not repeat them

const system = (max: number) =>
  `You consolidate a coding agent's finished session into long-term memory. From the harness's records (ground truth) and the transcript, write at most ${max} facts that would have saved time had they been known at the start: project conventions, commands that work, pitfalls and their fixes. One per line, starting with "- ", self-contained, under ${NOTE_MAX_CHARS} characters. Leave out task progress, anything already in <known>, and anything the records do not support. If nothing qualifies, reply NONE.`;

// The prompt ends on the instruction: read last, a transcript gets summarised (a small model
// wrote "changed X to Y" notes, which are task progress, not memory; seen on LFM2.5-2.6B, D64).
const ASK = `Do not summarise or continue the transcript. What was changed or fixed in this session is not a note: it is already in the code. Write only facts about this project that a different task here would need: how to run its checks, where things live, a convention, a pitfall and how to avoid it. Each line starts with "- ". If there is none, reply NONE.`;

export const parseNotes = (reply: string, max: number): string[] =>
  [...new Set([...reply.matchAll(/^\s*[-*]\s+(.+)$/gm)].map((m) => m[1]!.trim().slice(0, NOTE_MAX_CHARS)))].filter(Boolean).slice(0, max);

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
    `<transcript>\n${tail(o.transcript, Math.floor(budget(r) / 2))}\n</transcript>`,
    ASK,
  ].join("\n\n");
  // Only what memory does not hold yet counts as a note (a second dream of the same session repeats itself).
  const fresh = parseNotes(await ask(r, system(o.maxNotes), prompt, signal), o.maxNotes).filter((text) => !store.has(o.scope, text));
  const notes = fresh.map((text) => {
    const id = store.save({ scope: o.scope, kind: "note", text, sourceRun: o.session });
    if (o.links) store.link(o.session, "dreamed", memNode(id));
    return { id, text };
  });
  return { notes, forgotten };
}

export const renderDream = (d: DreamResult): string =>
  [d.notes.length ? `dream: ${d.notes.length} note${d.notes.length === 1 ? "" : "s"} saved (unverified until a run that recalls them is verified)` : "dream: nothing worth keeping", ...d.notes.map((n) => `  #${n.id} ${n.text}`), d.forgotten.length ? `forgot ${d.forgotten.length} memor${d.forgotten.length === 1 ? "y" : "ies"} that had lost trust` : "", ...d.forgotten.map((t) => `  - ${t}`)].filter(Boolean).join("\n");
