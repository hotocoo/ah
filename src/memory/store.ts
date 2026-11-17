import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

// Where a memory came from decides how much it is trusted before any use:
// - lesson: written by the harness from a failure that later-verified evidence resolved (D25, D26)
// - note: written by the model with memory_save (a claim, not evidence)
// - episode: a compaction summary (a faithful but unverified record)
export type MemoryKind = "lesson" | "note" | "episode";

export interface Memory {
  id: number;
  scope: string; // workspace root, or "global"
  kind: MemoryKind;
  text: string;
  trust: number; // 0..1, moved by outcomes of runs that recalled the memory
  uses: number;
  wins: number;
  createdAt: number;
  sourceRun: string | null;
}

export const PRIOR_TRUST: Record<MemoryKind, number> = { lesson: 0.8, note: 0.5, episode: 0.3 };
// Below this trust a memory is never recalled, and a dream forgets it.
export const MIN_TRUST = 0.15;

// Memory links: a graph kept as one edge table. Nodes are plain strings: a session or run
// id, memNode(id), fileNode(path), or a verdict. Edges: session -ran-> run, session -dreamed->
// memory, run -verdict-> verdict, run -recalled|learned-> memory, run -changed-> file.
export type LinkRel = "ran" | "verdict" | "recalled" | "learned" | "changed" | "dreamed";
export const memNode = (id: number) => `mem:${id}`;
export const fileNode = (path: string) => `file:${path}`;
const bare = (node: string) => node.slice(node.indexOf(":") + 1);

export interface SessionRun {
  run: string;
  verdict: string | null;
  recalled: Memory[];
  learned: Memory[];
  changed: string[];
}
export interface SessionMap {
  session: string;
  runs: SessionRun[];
  dreamed: Memory[];
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY,
  scope TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  trust REAL NOT NULL,
  uses INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  source_run TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS memories_dedupe ON memories(scope, text);
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(text, content='memories', content_rowid='id', tokenize='porter unicode61');
CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
CREATE TABLE IF NOT EXISTS links (
  src TEXT NOT NULL,
  rel TEXT NOT NULL,
  dst TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (src, rel, dst)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS links_dst ON links(dst);
`;

type Row = { id: number; scope: string; kind: MemoryKind; text: string; trust: number; uses: number; wins: number; created_at: number; source_run: string | null };
const toMemory = (r: Row): Memory => ({ id: r.id, scope: r.scope, kind: r.kind, text: r.text, trust: r.trust, uses: r.uses, wins: r.wins, createdAt: r.created_at, sourceRun: r.source_run });

// FTS5 query from free text: quoted terms OR-ed, so any shared word can match and
// punctuation in code identifiers never breaks the query syntax.
export function ftsQuery(text: string): string | null {
  const terms = [...new Set(text.toLowerCase().match(/[\p{L}\p{N}_]{3,}/gu) ?? [])].slice(0, 24);
  return terms.length ? terms.map((t) => `"${t}"`).join(" OR ") : null;
}

// Persistent memory: one SQLite file with full-text search. Retrieval ranks by
// relevance (bm25) weighted by trust, so memories that kept leading to verified runs
// outrank ones that did not, whatever their origin.
export class MemoryStore {
  readonly db: Database;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.exec(SCHEMA);
  }

  // Returns the id, or the existing id when the same text is already stored in the scope.
  save(m: { scope: string; kind: MemoryKind; text: string; sourceRun?: string; trust?: number }): number {
    const text = m.text.trim().slice(0, 4000);
    if (!text) throw new Error("memory text is empty");
    const existing = this.db.query("SELECT id FROM memories WHERE scope = ? AND text = ?").get(m.scope, text) as { id: number } | null;
    if (existing) return existing.id;
    const r = this.db.run("INSERT INTO memories (scope, kind, text, trust, created_at, source_run) VALUES (?, ?, ?, ?, ?, ?)", [
      m.scope,
      m.kind,
      text,
      m.trust ?? PRIOR_TRUST[m.kind],
      Date.now(),
      m.sourceRun ?? null,
    ]);
    return Number(r.lastInsertRowid);
  }

  has(scope: string, text: string): boolean {
    return Boolean(this.db.query("SELECT 1 FROM memories WHERE scope = ? AND text = ?").get(scope, text.trim()));
  }

  // Scopes searched: the workspace plus global. Score = relevance x trust.
  search(query: string, scopes: string[], limit = 5, minTrust = MIN_TRUST): (Memory & { score: number })[] {
    const q = ftsQuery(query);
    if (!q || !scopes.length) return [];
    const rows = this.db
      .query(
        `SELECT m.*, bm25(memories_fts) AS rank FROM memories_fts JOIN memories m ON m.id = memories_fts.rowid
         WHERE memories_fts MATCH ? AND m.scope IN (${scopes.map(() => "?").join(",")}) AND m.trust >= ?
         ORDER BY rank LIMIT ?`,
      )
      .all(q, ...scopes, minTrust, limit * 4) as (Row & { rank: number })[];
    // bm25 is negative (lower is better); map to a positive relevance.
    return rows
      .map((r) => ({ ...toMemory(r), score: -r.rank * r.trust }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  list(scopes: string[], limit = 200): Memory[] {
    if (!scopes.length) return [];
    return (this.db.query(`SELECT * FROM memories WHERE scope IN (${scopes.map(() => "?").join(",")}) ORDER BY created_at DESC LIMIT ?`).all(...scopes, limit) as Row[]).map(toMemory);
  }

  delete(id: number): boolean {
    this.db.run("DELETE FROM links WHERE dst = ?", [memNode(id)]);
    return this.db.run("DELETE FROM memories WHERE id = ?", [id]).changes > 0;
  }

  // Forgets what recall already ignores: memories whose trust fell below MIN_TRUST. Returns their text.
  prune(scopes: string[]): string[] {
    if (!scopes.length) return [];
    const rows = this.db.query(`SELECT id, text FROM memories WHERE scope IN (${scopes.map(() => "?").join(",")}) AND trust < ?`).all(...scopes, MIN_TRUST) as { id: number; text: string }[];
    for (const { id } of rows) this.delete(id);
    return rows.map((r) => r.text);
  }

  // Adds one edge (idempotent).
  link(src: string, rel: LinkRel, dst: string): void {
    this.db.run("INSERT OR IGNORE INTO links (src, rel, dst, created_at) VALUES (?, ?, ?, ?)", [src, rel, dst, Date.now()]);
  }

  private out(src: string, rel: LinkRel): string[] {
    return (this.db.query("SELECT dst FROM links WHERE src = ? AND rel = ? ORDER BY created_at, dst").all(src, rel) as { dst: string }[]).map((r) => r.dst);
  }

  private memories(nodes: string[]): Memory[] {
    return nodes.flatMap((n) => {
      const r = this.db.query("SELECT * FROM memories WHERE id = ?").get(Number(bare(n))) as Row | null;
      return r ? [toMemory(r)] : [];
    });
  }

  // One session's part of the graph: its runs in order, and what each recalled, learned and changed.
  sessionMap(session: string): SessionMap {
    const runs = this.out(session, "ran").map((run) => ({
      run,
      verdict: this.out(run, "verdict")[0] ?? null,
      recalled: this.memories(this.out(run, "recalled")),
      learned: this.memories(this.out(run, "learned")),
      changed: this.out(run, "changed").map(bare),
    }));
    return { session, runs, dreamed: this.memories(this.out(session, "dreamed")) };
  }

  // Reconsolidation: every memory recalled into a run moves toward 1 when the run
  // ended with verified evidence and toward 0 when it failed. Unverified completions
  // count as a use but move nothing (no evidence either way).
  reinforce(ids: number[], outcome: "verified" | "failed" | "unverified", rate = 0.2): void {
    for (const id of new Set(ids)) {
      if (outcome === "verified") this.db.run("UPDATE memories SET uses = uses + 1, wins = wins + 1, trust = trust + (1 - trust) * ? WHERE id = ?", [rate, id]);
      else if (outcome === "failed") this.db.run("UPDATE memories SET uses = uses + 1, trust = trust * (1 - ?) WHERE id = ?", [rate, id]);
      else this.db.run("UPDATE memories SET uses = uses + 1 WHERE id = ?", [id]);
    }
  }

  close(): void {
    this.db.close();
  }
}

const MEMORY_PREVIEW_CHARS = 120;
const memoryLine = (label: string, m: Memory) => `  ${label} #${m.id} [${m.kind}, trust ${m.trust.toFixed(2)}] ${m.text.replace(/\s+/g, " ").slice(0, MEMORY_PREVIEW_CHARS)}`;

// The session map as text, for /memory and as dream input.
export function renderSessionMap(map: SessionMap): string {
  if (!map.runs.length && !map.dreamed.length) return "nothing recorded for this session yet";
  const out = [`session ${map.session}: ${map.runs.length} run${map.runs.length === 1 ? "" : "s"}`];
  for (const r of map.runs) {
    out.push(`${r.run} ${r.verdict ?? "running"}${r.changed.length ? ` changed ${r.changed.join(", ")}` : ""}`);
    out.push(...r.recalled.map((m) => memoryLine("recalled", m)), ...r.learned.map((m) => memoryLine("learned", m)));
  }
  if (map.dreamed.length) out.push("dreamed", ...map.dreamed.map((m) => memoryLine("noted", m)));
  return out.join("\n");
}
