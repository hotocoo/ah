#!/usr/bin/env bun
// Builds release artifacts into dist/release/:
//   ah-<v>-<os>-<arch>[.exe]   standalone CLI binaries (bun --compile, UI embedded)
//   ah-<v>-macos-<arch>.dmg    ah.app (double-click: pick a folder, the web app opens) + CLI inside
//   ah-<v>-windows-x64.zip     ah.exe + "Start ah.cmd" launcher
// Usage: bun scripts/release.ts [--only darwin-arm64,windows-x64]
// The .dmg step needs macOS (hdiutil, codesign); elsewhere it is skipped with a note.
import { $ } from "bun";
import { chmodSync, cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };

const TARGETS = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "windows-x64"] as const;
const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1]!.split(",") : null;
const version = pkg.version;
const out = join(import.meta.dir, "..", "dist", "release");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const plist = (arch: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>ah</string>
  <key>CFBundleDisplayName</key><string>ah</string>
  <key>CFBundleIdentifier</key><string>dev.ah.harness</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>ah-launcher</string>
  <key>LSMinimumSystemVersion</key><string>${arch === "arm64" ? "11.0" : "10.15"}</string>
  <key>NSHighResolutionCapable</key><true/>
</dict></plist>
`;

// The app opens a Terminal window running `ah serve --pick`: a folder dialog, then the browser.
// Closing that window stops ah, so there is never a server running with no way to quit it.
// The Terminal script is written at launch time, not shipped: a shipped .command file keeps the
// download quarantine and Gatekeeper refuses it, and scripting Terminal with AppleScript needs an
// automation permission prompt. `open -a Terminal <file>` goes through LaunchServices instead.
const LAUNCHER = `#!/bin/bash
ah="$(cd "$(dirname "$0")" && pwd)/ah"
dir="$HOME/Library/Application Support/ah"
mkdir -p "$dir"
printf '#!/bin/bash\\nclear\\necho "ah is running. Close this window to stop it."\\nexec "%s" serve --pick\\n' "$ah" > "$dir/start.command"
chmod +x "$dir/start.command"
open -a Terminal "$dir/start.command"
`;
const START_CMD = `@echo off\r
title ah\r
echo ah is running. Close this window to stop it.\r
"%~dp0ah.exe" serve --pick\r
pause\r
`;

async function macApp(bin: string, arch: string) {
  const stage = join(out, `stage-${arch}`);
  const app = join(stage, "ah.app", "Contents");
  mkdirSync(join(app, "MacOS"), { recursive: true });
  cpSync(bin, join(app, "MacOS", "ah"));
  writeFileSync(join(app, "Info.plist"), plist(arch));
  writeFileSync(join(app, "MacOS", "ah-launcher"), LAUNCHER);
  for (const f of ["MacOS/ah", "MacOS/ah-launcher"]) chmodSync(join(app, f), 0o755);
  // Ad-hoc signature: arm64 macOS refuses unsigned code. A download is still blocked once, because there is no
  // Developer ID notarization: System Settings > Privacy & Security > Open Anyway.
  await $`codesign --force --deep -s - ${join(stage, "ah.app")}`.quiet();
  await $`ln -s /Applications ${join(stage, "Applications")}`.quiet();
  const dmg = join(out, `ah-${version}-macos-${arch}.dmg`);
  await $`hdiutil create -volname ah -srcfolder ${stage} -ov -format UDZO ${dmg}`.quiet();
  rmSync(stage, { recursive: true, force: true });
  return dmg;
}

const made: string[] = [];
for (const target of TARGETS) {
  if (only && !only.includes(target)) continue;
  const [os, arch] = target.split("-") as [string, string];
  const exe = os === "windows" ? ".exe" : "";
  const bin = join(out, `ah-${version}-${os === "darwin" ? "macos" : os}-${arch}${exe}`);
  await $`bun build ${join(import.meta.dir, "..", "src/cli/main.ts")} --compile --minify --target=bun-${target} --outfile ${bin}`.quiet();
  made.push(bin);
  if (os === "darwin") {
    if (process.platform === "darwin") made.push(await macApp(bin, arch));
    else console.log(`skip ${target} .dmg: needs macOS`);
  }
  if (os === "windows") {
    const stage = join(out, "stage-windows");
    mkdirSync(stage, { recursive: true });
    cpSync(bin, join(stage, "ah.exe"));
    writeFileSync(join(stage, "Start ah.cmd"), START_CMD);
    const zip = join(out, `ah-${version}-windows-${arch}.zip`);
    await $`cd ${stage} && zip -q -r ${zip} .`.quiet();
    rmSync(stage, { recursive: true, force: true });
    made.push(zip);
  }
}
await $`cd ${out} && shasum -a 256 ${made.map((m) => m.slice(out.length + 1))} > SHA256SUMS`.quiet();
for (const m of made) console.log(m.slice(out.length + 1));
