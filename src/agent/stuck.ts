// Repeated-action detection (OpenHands StuckDetector style): the same tool call with the same
// result, again and again, means the model is circling. Deterministic; no model involved.

export interface StuckOptions {
  nudgeAt: number; // same (call, result) this many times within the window: nudge
  resetAt: number; // ...this many times: rebuild the context
  window: number; // recent tool calls inspected
}

export type StuckVerdict = { kind: "repeat" | "alternate"; count: number; reset: boolean } | null;

// Stable JSON: key order must not make two identical calls look different.
const canon = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, canon(x)])) : v;

export class StuckDetector {
  private keys: string[] = [];

  constructor(private o: StuckOptions) {}

  record(name: string, input: Record<string, unknown>, content: string): StuckVerdict {
    this.keys.push(`${name}\0${JSON.stringify(canon(input))}\0${Bun.hash(content)}`);
    this.keys = this.keys.slice(-this.o.window);
    const k = this.keys.at(-1)!;
    const count = this.keys.filter((x) => x === k).length;
    if (count >= this.o.nudgeAt) return { kind: "repeat", count, reset: count >= this.o.resetAt };
    // A,B,A,B: two different identical-result calls trading places.
    const [a, b, c, d] = this.keys.slice(-4);
    if (d !== undefined && a === c && b === d && a !== b) return { kind: "alternate", count: 2, reset: false };
    return null;
  }

  clear() {
    this.keys = [];
  }
}

export const stuckNote = (v: NonNullable<StuckVerdict>) =>
  `\n[ah] You already ran ${v.kind === "repeat" ? "this exact call" : "these two calls, alternating,"} with the same result (${v.kind === "repeat" ? `${v.count} times recently` : "4 calls in a row"}). Repeating it will not change the outcome: try a different approach.`;
