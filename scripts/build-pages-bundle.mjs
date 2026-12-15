#!/usr/bin/env node
// Build the combined Cloudflare Pages bundle for best-take.pages.dev:
//   .pages-bundle/          <- all of webapp/ (including _headers)
//   .pages-bundle/record/   <- clickrec/dist/ built with VITE_BASE_PATH=/record/
//
// The staging directory is gitignored; never commit it or clickrec/dist/.
//
// Usage:
//   node scripts/build-pages-bundle.mjs [--deploy] [--project-name <name>]
// --deploy runs: npx -y wrangler pages deploy .pages-bundle
//                --project-name <name, default "best-take"> --commit-dirty=true
//
// Node 18+ ESM, zero extra dependencies.

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const stagingDir = join(repoRoot, ".pages-bundle");
const clickrecDir = join(repoRoot, "clickrec");
const webappDir = join(repoRoot, "webapp");

const args = process.argv.slice(2);
const deploy = args.includes("--deploy");
let projectName = "best-take";
const pnIdx = args.indexOf("--project-name");
if (pnIdx !== -1 && args[pnIdx + 1]) projectName = args[pnIdx + 1];
const unknown = args.filter(
  (a, i) => a !== "--deploy" && a !== "--project-name" && i !== pnIdx + 1,
);
if (unknown.length) {
  console.error(`build-pages-bundle: unknown argument(s): ${unknown.join(" ")}`);
  process.exit(1);
}

function run(cmd, cmdArgs, { cwd, env } = {}) {
  const result = spawnSync(cmd, cmdArgs, {
    cwd,
    env: env || process.env,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (result.error) {
    console.error(`build-pages-bundle: failed to run ${cmd}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`build-pages-bundle: ${cmd} ${cmdArgs.join(" ")} exited ${result.status}`);
    process.exit(result.status || 1);
  }
}

function fail(message) {
  console.error(`build-pages-bundle: ${message}`);
  process.exit(1);
}

// 1. Build clickrec/ scoped under /record/.
if (!existsSync(join(clickrecDir, "package.json"))) fail("clickrec/package.json missing");
if (!existsSync(join(clickrecDir, "node_modules"))) {
  console.log("build-pages-bundle: installing clickrec dependencies (npm ci)…");
  run("npm", ["ci"], { cwd: clickrecDir });
}
console.log("build-pages-bundle: building clickrec with VITE_BASE_PATH=/record/ …");
run("npm", ["run", "build"], {
  cwd: clickrecDir,
  env: { ...process.env, VITE_BASE_PATH: "/record/" },
});
const distDir = join(clickrecDir, "dist");
if (!existsSync(join(distDir, "index.html"))) fail("clickrec/dist/index.html missing after build");

// 2. Assemble the staging bundle (fresh every run).
rmSync(stagingDir, { recursive: true, force: true });
mkdirSync(join(stagingDir, "record"), { recursive: true });
cpSync(webappDir, stagingDir, { recursive: true });
cpSync(distDir, join(stagingDir, "record"), { recursive: true });

// 3. Verify the bundle shape before reporting success or deploying.
for (const required of ["index.html", "_headers", "record/index.html", "record/sw.js", "record/manifest.webmanifest"]) {
  if (!existsSync(join(stagingDir, required))) fail(`bundle missing ${required}`);
}
console.log(`build-pages-bundle: bundle ready at ${stagingDir} (webapp/ + record/)`);

// 4. Optional deploy to Cloudflare Pages.
if (deploy) {
  console.log(`build-pages-bundle: deploying to Cloudflare Pages project "${projectName}"…`);
  run("npx", ["-y", "wrangler", "pages", "deploy", ".pages-bundle",
    "--project-name", projectName, "--commit-dirty=true"], { cwd: repoRoot });
  console.log("build-pages-bundle: deploy command completed");
}
