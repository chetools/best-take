#!/usr/bin/env node
// Doctor diagnostic script for Best Take grading setup.
// Verifies configuration permissions, keys, worker connectivity, and hook scripts.
// Fails closed (non-zero exit) on any check failure. Never prints secret values.

import {
  readFileSync,
  statSync,
  existsSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

const graderOnly = process.argv.slice(2).includes("--grader-only");
const unknownArgs = process.argv.slice(2).filter((a) => a !== "--grader-only");
if (unknownArgs.length > 0) {
  console.error("DOCTOR FAIL: unknown argument(s): " + unknownArgs.join(" "));
  console.error("Usage: node skills/doctor.mjs [--grader-only]");
  process.exit(1);
}

const homeDir = process.env.HOME || homedir();
const customSkillsDir =
  process.env.CUSTOM_SKILLS_DIR || join(homeDir, "workspace", "custom-skills");
const hooksDir = process.env.HOOKS_DIR || join(homeDir, "hooks");

const pkgSkillDir = join(customSkillsDir, "local-prompt-package-builder");
const gradeSkillDir = join(customSkillsDir, "local-grading-poll");
const pkgConfigPath = join(pkgSkillDir, "config.json");
const gradeConfigPath = join(gradeSkillDir, "config.json");

const pkgAdminScript = join(pkgSkillDir, "scripts", "pkg_admin.mjs");
const gradeJobsScript = join(gradeSkillDir, "scripts", "grade_jobs.mjs");
const pollScript = join(hooksDir, "scripts", "grading-poll.sh");
const expectedActiveJson = join(hooksDir, "state", "grading-active.json");

function fail(msg) {
  console.error("DOCTOR FAIL: " + msg);
  process.exit(1);
}

function checkConfig(filePath, requiredTokenKey) {
  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    fail(`Config file missing or inaccessible: ${filePath}`);
  }

  // Permissions check: fail closed if permissions are wider than 0600.
  // Any permissions granting group/other access (0077) or execute bits (0111) are rejected.
  const mode = stat.mode & 0o777;
  if ((mode & ~0o600) !== 0) {
    fail(
      `Permissions for ${filePath} are wider than 0600 (got 0${mode.toString(8)})`,
    );
  }

  let content;
  try {
    content = readFileSync(filePath, "utf8");
  } catch (err) {
    fail(`Failed to read config file ${filePath}: ${err.message}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    fail(`Config file is not valid JSON: ${filePath}`);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail(`Config file is not a JSON object: ${filePath}`);
  }

  if (
    typeof parsed.worker !== "string" ||
    !parsed.worker.trim()
  ) {
    fail(`Config file ${filePath} is missing required key: worker`);
  }

  if (parsed.worker.includes("REDACTED")) {
    fail(`Config file ${filePath} holds REDACTED placeholder in worker URL`);
  }

  if (
    typeof parsed[requiredTokenKey] !== "string" ||
    !parsed[requiredTokenKey].trim()
  ) {
    fail(`Config file ${filePath} is missing required key: ${requiredTokenKey}`);
  }

  if (parsed[requiredTokenKey] === "REDACTED") {
    fail(
      `Config file ${filePath} holds REDACTED placeholder for ${requiredTokenKey}`,
    );
  }

  return parsed;
}

// 1. Verify config files exist, have proper permissions, and contain valid keys.
// --grader-only skips the package-builder (adminToken) checks for overflow /
// hot-standby grader accounts that hold no admin config; every grading check
// below still fails closed.
if (graderOnly) {
  console.log("SKIP: package builder config (--grader-only)");
} else {
  console.log("Checking package builder config...");
  checkConfig(pkgConfigPath, "adminToken");
  console.log("PASS: package builder config valid (mode 0600, keys present)");
}

console.log("Checking grading poll config...");
checkConfig(gradeConfigPath, "gradingToken");
console.log("PASS: grading poll config valid (mode 0600, keys present)");

// 2. Verify worker connectivity with pkg_admin.mjs list (unless
// --grader-only) and grade_jobs.mjs list
if (graderOnly) {
  console.log("SKIP: pkg_admin.mjs list (--grader-only)");
} else {
  console.log("Checking pkg_admin.mjs list against configured worker...");
  if (!existsSync(pkgAdminScript)) {
    fail(`pkg_admin.mjs script not found at ${pkgAdminScript}`);
  }
  const pkgRun = spawnSync(process.execPath, [pkgAdminScript, "list"], {
    cwd: pkgSkillDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (pkgRun.status !== 0) {
    const errOutput = (pkgRun.stderr || pkgRun.stdout || "").trim();
    fail(
      `pkg_admin.mjs list failed (exit code ${pkgRun.status})${errOutput ? ": " + errOutput : ""}`,
    );
  }
  console.log("PASS: pkg_admin.mjs list exited 0");
}

console.log("Checking grade_jobs.mjs list against configured worker...");
if (!existsSync(gradeJobsScript)) {
  fail(`grade_jobs.mjs script not found at ${gradeJobsScript}`);
}
const gradeRun = spawnSync(process.execPath, [gradeJobsScript, "list"], {
  cwd: gradeSkillDir,
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
});
if (gradeRun.status !== 0) {
  const errOutput = (gradeRun.stderr || gradeRun.stdout || "").trim();
  fail(
    `grade_jobs.mjs list failed (exit code ${gradeRun.status})${errOutput ? ": " + errOutput : ""}`,
  );
}
console.log("PASS: grade_jobs.mjs list exited 0");

// 3. Verify grading-poll.sh exists, is executable, points to config, and uses active ledger
console.log(`Verifying grading-poll.sh at ${pollScript}...`);
let pollStat;
try {
  pollStat = statSync(pollScript);
} catch {
  fail(`grading-poll.sh does not exist at ${pollScript}`);
}

if ((pollStat.mode & 0o111) === 0) {
  fail(`grading-poll.sh is not executable at ${pollScript}`);
}

let pollContent;
try {
  pollContent = readFileSync(pollScript, "utf8");
} catch (err) {
  fail(`Failed to read ${pollScript}: ${err.message}`);
}

if (pollContent.includes("__CONFIG_PATH__")) {
  fail("grading-poll.sh still contains unrendered __CONFIG_PATH__ placeholder");
}

if (!pollContent.includes(gradeConfigPath)) {
  fail(`grading-poll.sh does not point to ${gradeConfigPath}`);
}

if (
  !pollContent.includes("grading-active.json") ||
  (!pollContent.includes(expectedActiveJson) &&
    !pollContent.includes("$HOME/hooks/state/grading-active.json"))
) {
  fail(`grading-poll.sh does not reference ${expectedActiveJson}`);
}
console.log("PASS: grading-poll.sh verified (executable, correct paths)");

// 4. Non-mutating dry-run of grading-poll.sh with HATCH_HOOK_DRY_RUN=1
console.log("Running dry-run of grading-poll.sh...");
let tempShimPath = null;
try {
  let runtimePath = process.env.HATCH_HOOK_RUNTIME;
  if (!runtimePath || !existsSync(runtimePath)) {
    tempShimPath = join(
      tmpdir(),
      `hatch-hook-runtime-shim-${Date.now()}-${process.pid}.sh`,
    );
    const shimContent = `#!/usr/bin/env bash\nlog() { :; }\nsilent() { :; }\nwake() { :; }\n`;
    writeFileSync(tempShimPath, shimContent, { mode: 0o700 });
    runtimePath = tempShimPath;
  }

  const pollDryRun = spawnSync("bash", [pollScript], {
    env: {
      ...process.env,
      HATCH_HOOK_RUNTIME: runtimePath,
      HATCH_HOOK_DRY_RUN: "1",
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  if (pollDryRun.status !== 0) {
    const errOutput = (pollDryRun.stderr || pollDryRun.stdout || "").trim();
    fail(
      `grading-poll.sh dry-run failed (exit code ${pollDryRun.status})${errOutput ? ": " + errOutput : ""}`,
    );
  }
  console.log("PASS: grading-poll.sh dry-run exited 0");
} finally {
  if (tempShimPath) {
    try {
      unlinkSync(tempShimPath);
    } catch {
      // ignore
    }
  }
}

console.log("All doctor checks passed successfully.");
process.exit(0);
