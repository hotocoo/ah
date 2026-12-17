import { expect, test } from "bun:test";

// Through a shell pipe (an OS pipe, as when inbench captures `ah run --json`): Bun.spawn's own pipe buffers enough
// to hide the bug, a plain pipe does not.
test("exitAfterDrain keeps a >128 KiB stdout line whole when piped (--json run_end)", async () => {
  const n = 300_000;
  const script = `import { exitAfterDrain } from "./src/cli/main.ts"; process.stdout.write("x".repeat(${n}) + "\\n"); exitAfterDrain(3);`;
  const p = Bun.spawn(["sh", "-c", `bun -e '${script}' | wc -c`], {
    cwd: `${import.meta.dir}/..`, stdout: "pipe", stderr: "ignore",
  });
  expect(Number((await new Response(p.stdout).text()).trim())).toBe(n + 1);
});
