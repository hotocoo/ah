// The evidence ledger: what the harness itself observed during a run, as opposed to
// what the model says happened. It drives three things (see docs/ARCHITECTURE-NEXT.md):
//  1. the completion gate: a run that changed files may not end before a check passed;
//  2. memory admission: lessons are written only from failures that verified evidence
//     later resolved, never from the model's own account;
//  3. reconsolidation: recalled memories gain or lose trust by the run's verdict.
//
// Prediction error is implicit: an agent issues an action because it expects it to
// succeed, so every failed action is a surprise. Surprises open anomalies; an anomaly
// closes when the same kind of action later succeeds, and the actions in between are
// the candidate explanation.

import { checkCouldNotRun } from "./review.ts";

export type Verdict = "verified" | "failed" | "unverified" | "none";

export interface Observation {
  name: string;
  input: Record<string, unknown>;
  summary: string;
  isError: boolean;
  denied: boolean;
  content: string;
  changedFiles: string[];
  turn: number;
}

interface Anomaly {
  key: string;
  summary: string;
  error: string;
  turn: number;
  between: string[]; // mutating actions taken while the anomaly was open
}

export interface Lesson {
  text: string;
  turn: number;
}

// Words that mark a shell command as a check (tests, builds, type checks, linters).
// Generic toolchain vocabulary, not project data: the project's own detected test
// command is added per session.
// Compilers count: `clang -o t a.c test.c && ./t` is a project's whole test (a C task's check was never seen as one).
const CHECK_WORDS = /\b(test|tests|unittest|spec|build|tsc|typecheck|type-check|lint|check|vet|clippy|pytest|mypy|ruff|eslint|jest|vitest|mocha|cargo|go\s+(test|build|vet)|make|mvn|gradle|gradlew|ctest|dotnet\s+(test|build)|clang|gcc|cc|rustc|javac|swiftc)(?![\w+-])/i;

// Commands that only move text around: a check word in their arguments (a heredoc writing a
// test file, `echo "run tests"`) does not make them a check.
const NOT_A_CHECK = new Set(["cat", "echo", "printf", "tee", "ls", "cd", "rm", "mkdir", "cp", "mv", "touch", "sed", "awk", "grep", "rg", "find", "head", "tail", "wc", "chmod", "git"]);

// A shell command is a check when one of its segments *runs* a check: the heredoc body and quoted
// strings are ignored, and a segment whose program only handles text does not count.
export function isCheckCommand(cmd: string, testCommand: string | null = null): boolean {
  const head = cmd.split("\n")[0]!.replace(/'[^']*'|"[^"]*"/g, "''");
  if (testCommand && head.includes(testCommand)) return true;
  return head.split(/&&|\|\||[;|]/).some((seg) => {
    const words = seg.trim().replace(/<<-?\s*\S+.*$/, "").split(/\s+/).filter((w) => w && !/^[A-Z_][A-Z0-9_]*=/.test(w));
    const prog = (words[0] ?? "").split("/").at(-1)!;
    return Boolean(prog) && !NOT_A_CHECK.has(prog) && !/[<>]/.test(prog) && CHECK_WORDS.test(words.join(" "));
  });
}

const firstLine = (s: string) =>
  s
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith("$ ") && !/^exit code/i.test(l) && !/^\[(stdout|stderr)\]$/.test(l))
    ?.slice(0, 200) ?? "";

// What makes two failures "the same error": the last two output lines (errors and tracebacks end there; the
// first line is often a runner banner shared by every run), minus ah's markers, paths and numbers.
const normalizeError = (content: string) =>
  content
    .split("\n")
    .filter((l) => l.trim() && !/^\[(exit|timed out|stderr)/.test(l.trim()))
    .slice(-2)
    .join(" ")
    .replace(/\S*[\/\\]\S*/g, "")
    .replace(/\d+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

const TEST_FILE = /(^|[\/_.-])(test|tests|spec)([\/_.-]|$)|_test\.\w+$/i;

export class EvidenceLedger {
  private dirty = new Set<string>(); // files changed since the last passing check
  private ownTests = new Set<string>(); // test files the model wrote or changed this run
  private warnedTests = new Set<string>();
  private everChanged = false;
  private lastCheck: { passed: boolean; turn: number; summary: string; error?: string } | null = null;
  private open = new Map<string, Anomaly>();
  private resolved: Lesson[] = [];
  surprises = 0;
  failureStreak = 0; // consecutive failed actions with a matching error (a different error restarts at 1)
  private recentErrors: string[] = [];
  checksPassed = 0;
  checksFailed = 0;

  constructor(private testCommand: string | null = null, private failureWindow = 3) {}

  // A check that fails in a test the model itself just wrote: the test's expectation may be
  // the mistake. Said once per file, as a fact the harness observed.
  ownTestNote(o: Pick<Observation, "name" | "input" | "isError" | "content">): string {
    if ((!o.isError && !maskedFailure(o)) || !this.isCheck(o)) return "";
    const named = [...this.ownTests].filter((f) => !this.warnedTests.has(f) && o.content.includes(f.split("/").pop()!));
    if (!named.length) return "";
    named.forEach((f) => this.warnedTests.add(f));
    return `\n[ah] The failure is in ${named.join(", ")}, which you wrote or changed in this session. If a failing assertion expects behavior the task did not ask for, the test is wrong: fix the test. Change the code only where the task requires.`;
  }

  // A check whose runner is not installed (`python3 -m pytest` without pytest, exit 127) did not fail: it never ran.
  // Like the goal judge (D38), the ledger lets it decide nothing, and the model is told once not to chase the install
  // (an ah agent spent 11 of 15 turns trying to install pytest outside its workspace).
  couldNotRun(o: Pick<Observation, "name" | "input" | "isError" | "content">): boolean {
    if (!o.isError || !this.isCheck(o)) return false;
    const command = String(o.input.command ?? /^\$ (.+)$/m.exec(o.content)?.[1] ?? this.testCommand ?? "");
    const code = Number([...o.content.matchAll(/\[exit (\d+)\]/g)].at(-1)?.[1] ?? 1);
    return checkCouldNotRun(command, { code, stdout: o.content, stderr: "" });
  }
  private warnedRunner = false;
  runnerNote(o: Pick<Observation, "name" | "input" | "isError" | "content">): string {
    if (this.warnedRunner || !this.couldNotRun(o)) return "";
    this.warnedRunner = true;
    return "\n[ah] This check could not run: its test runner is not installed here, so it says nothing about your code. Do not spend turns installing it unless the task asks you to. Check the code another way (python3 -m unittest, a short script that imports and exercises it, the compiler), and say in your final reply that this check could not run.";
  }

  isCheck(o: Pick<Observation, "name" | "input">): boolean {
    if (o.name === "run_tests") return true;
    if (o.name !== "bash") return false;
    return isCheckCommand(String(o.input.command ?? ""), this.testCommand);
  }

  observe(o: Observation): void {
    if (o.denied) return;
    const check = this.isCheck(o);
    const key = check ? "check" : o.name;
    if (o.changedFiles.length) {
      this.everChanged = true;
      o.changedFiles.forEach((f) => this.dirty.add(f));
      o.changedFiles.filter((f) => TEST_FILE.test(f)).forEach((f) => this.ownTests.add(f));
    }
    // A syntax warning after a write is a failed action even though the write succeeded.
    const failed = o.isError || /WARNING: the file now has a syntax error/.test(o.content) || (check && maskedFailure(o));
    if (check && !this.couldNotRun(o)) {
      this.lastCheck = { passed: !failed, turn: o.turn, summary: o.summary, ...(failed ? { error: failureExcerpt(o.content) } : {}) };
      if (failed) this.checksFailed++;
      else {
        this.checksPassed++;
        this.dirty.clear();
      }
    }
    // Mutating actions taken while another kind of action is failing are its candidate fix.
    if (!o.isError && o.changedFiles.length) for (const a of this.open.values()) if (a.key !== key && a.between.length < 6) a.between.push(o.summary);
    if (failed) {
      // Iterating (build error, then a test failure, then another) is progress; only a repeating error is a stall.
      const err = normalizeError(o.content);
      this.failureStreak = this.recentErrors.includes(err) ? this.failureStreak + 1 : 1;
      this.recentErrors = [...this.recentErrors, err].slice(-this.failureWindow);
    } else this.failureStreak = 0;
    if (failed) {
      this.surprises++;
      const prev = this.open.get(key);
      // Keep the first failure of a streak: it is the one the fix explains.
      if (!prev) this.open.set(key, { key, summary: o.summary, error: firstLine(o.content), turn: o.turn, between: [] });
    } else {
      const a = this.open.get(key);
      if (a) {
        this.open.delete(key);
        // Only failures that took real work to fix are worth remembering; an
        // immediate retry that succeeded teaches nothing.
        if (a.between.length) this.resolved.push({ turn: o.turn, text: lessonText(a, o) });
      }
    }
  }

  // Files are changed and no check has passed since. `lastFailed` says a check ran and failed.
  unverified(): { files: string[]; lastFailed: boolean; check?: string; error?: string } | null {
    if (!this.dirty.size) return null;
    const failed = this.lastCheck && !this.lastCheck.passed ? this.lastCheck : null;
    return { files: [...this.dirty].sort(), lastFailed: Boolean(failed), ...(failed ? { check: failed.summary, error: failed.error } : {}) };
  }

  // Harness-known state for a rebuilt context: what is true regardless of what the model
  // remembers. Compaction puts this above the model-written summary (D30).
  snapshot(): string {
    const lines: string[] = [];
    lines.push(this.lastCheck ? `- Last check (turn ${this.lastCheck.turn}): \`${this.lastCheck.summary}\` ${this.lastCheck.passed ? "PASSED" : "FAILED"}` : "- No check has run yet.");
    lines.push(`- Checks so far: ${this.checksPassed} passed, ${this.checksFailed} failed. Failed actions: ${this.surprises}.`);
    if (this.dirty.size) lines.push(`- Changed since the last passing check: ${[...this.dirty].sort().join(", ")}`);
    for (const a of this.open.values()) lines.push(`- Still failing: \`${a.summary}\` since turn ${a.turn}${a.error ? `: ${a.error}` : ""}`);
    for (const l of this.resolved.slice(-3)) lines.push(`- Fixed earlier: ${l.text}`);
    return lines.join("\n");
  }

  verdict(completed: boolean): Verdict {
    if (!completed) return this.everChanged || this.checksFailed ? "failed" : "none";
    if (!this.everChanged) return this.checksPassed ? "verified" : "none";
    if (this.dirty.size) return this.lastCheck && !this.lastCheck.passed ? "failed" : "unverified";
    return "verified";
  }

  // Lessons are admitted only when the run as a whole ended verified (D25).
  lessons(verdict: Verdict, max = 3): Lesson[] {
    return verdict === "verified" ? this.resolved.slice(-max) : [];
  }
}

// `make test; echo "exit=$?"` exits 0 whatever the tests did: the shell status is echo's. When the command prints
// `$?` itself, the printed status is the check's (Qwen4 wrote this form in most of its checks).
export function maskedFailure(o: Pick<Observation, "input" | "content">): boolean {
  if (!/\$\?/.test(String(o.input.command ?? ""))) return false;
  return [...o.content.matchAll(/\b(?:exit|status|rc|code)\s*[=:]\s*(\d+)\b/gi)].some((m) => m[1] !== "0");
}

// The lines of a failing check that say what failed (error/fail/assert lines), else its tail.
function failureExcerpt(content: string, max = 12): string {
  const lines = content.split("\n").map((l) => l.trimEnd()).filter(Boolean);
  const hits = lines.filter((l) => /\b(error|fail(ed|ure)?|assert|expected|panic|exception|traceback)\b/i.test(l));
  return (hits.length ? hits : lines.slice(-max)).slice(0, max).join("\n").slice(0, 1500);
}

function lessonText(a: Anomaly, fixed: Observation): string {
  const err = a.error ? ` failed with "${a.error}"` : " failed";
  return `\`${a.summary}\`${err}. Resolved by: ${a.between.join("; ")}; then \`${fixed.summary}\` succeeded.`;
}
